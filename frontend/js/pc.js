// ===============================================================
//  NEXUS AI — PC : panneau espace de travail
// ---------------------------------------------------------------
//  Fichiers texte/code isolés par compte (API /workspace), éditeur
//  simple, exécution JavaScript dans un Worker isolé du navigateur
//  (2 s max, aucun réseau), journal des actions. Les actions
//  proposées par le modèle (bloc nexus-pc-actions) ne sont jamais
//  appliquées sans clic de confirmation de l'utilisateur, et la
//  suppression demande une confirmation explicite.
// ===============================================================
(function () {
  'use strict';

  var RUN_TIMEOUT_MS = 2000;
  var state = {
    files: [], usage: null, currentId: null, currentName: '',
    dirty: false, running: false, journal: [],
  };

  function el(id) { return document.getElementById(id); }
  function apiBase() { return (window.NEXUS_CONFIG && window.NEXUS_CONFIG.API_BASE) || ''; }
  function headers() {
    return typeof authHeaders === 'function'
      ? authHeaders()
      : { 'Content-Type': 'application/json' };
  }

  async function api(path, options) {
    var res = await fetch(apiBase() + path, Object.assign(
      { headers: headers(), cache: 'no-store' }, options || {}));
    var data = null;
    try { data = await res.json(); } catch (e) { /* réponse vide */ }
    if (!res.ok) {
      throw new Error((data && data.error) || ('Erreur ' + res.status));
    }
    return data;
  }

  function setStatus(text, isError) {
    var node = el('pc-status');
    if (!node) return;
    node.textContent = text || '';
    node.classList.toggle('pc-status-error', !!isError);
  }

  function formatSize(bytes) {
    if (bytes < 1024) return bytes + ' o';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' Ko';
    return (bytes / 1024 / 1024).toFixed(2) + ' Mo';
  }

  function renderUsage() {
    var node = el('pc-usage');
    if (!node || !state.usage) return;
    node.textContent = state.usage.count + ' / ' + state.usage.maxFiles +
      ' fichiers · ' + formatSize(state.usage.bytes) + ' / ' +
      formatSize(state.usage.maxTotalBytes);
  }

  function renderFiles() {
    var list = el('pc-file-list');
    if (!list) return;
    list.replaceChildren();
    if (!state.files.length) {
      var empty = document.createElement('p');
      empty.className = 'pc-empty';
      empty.textContent = 'Aucun fichier pour le moment. Crée ton premier fichier, ou demande à Nexus AI de t’en proposer un.';
      list.appendChild(empty);
      return;
    }
    state.files.forEach(function (file) {
      var row = document.createElement('div');
      row.className = 'pc-file-row' + (file.id === state.currentId ? ' active' : '');
      var open = document.createElement('button');
      open.type = 'button';
      open.className = 'pc-file-open';
      var name = document.createElement('strong');
      name.textContent = file.name;
      var meta = document.createElement('span');
      meta.textContent = formatSize(file.size);
      open.append(name, meta);
      open.addEventListener('click', function () { openFile(file.id); });
      var del = document.createElement('button');
      del.type = 'button';
      del.className = 'pc-file-delete';
      del.textContent = 'Supprimer';
      del.setAttribute('aria-label', 'Supprimer ' + file.name);
      del.addEventListener('click', function () { confirmDelete(file); });
      row.append(open, del);
      list.appendChild(row);
    });
  }

  var ACTION_LABELS = {
    file_created: 'Fichier créé', file_updated: 'Fichier modifié',
    file_deleted: 'Fichier supprimé', file_read: 'Fichier lu',
    code_run: 'Code exécuté', code_run_error: 'Erreur d’exécution',
    code_run_timeout: 'Exécution coupée (délai dépassé)',
    action_proposed: 'Action proposée par Nexus AI',
  };

  function renderJournal() {
    var list = el('pc-journal');
    if (!list) return;
    list.replaceChildren();
    if (!state.journal.length) {
      var empty = document.createElement('p');
      empty.className = 'pc-empty';
      empty.textContent = 'Aucune action pour le moment.';
      list.appendChild(empty);
      return;
    }
    state.journal.slice(0, 30).forEach(function (entry) {
      var row = document.createElement('div');
      row.className = 'pc-journal-row';
      var label = document.createElement('strong');
      label.textContent = ACTION_LABELS[entry.action] || entry.action;
      var detail = document.createElement('span');
      var when = entry.createdAt
        ? new Date(entry.createdAt).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
        : '';
      detail.textContent = [entry.fileName, entry.detail, when].filter(Boolean).join(' · ');
      row.append(label, detail);
      list.appendChild(row);
    });
  }

  async function refresh() {
    var data = await api('/workspace/files');
    state.files = data.files || [];
    state.usage = data.usage || null;
    renderFiles();
    renderUsage();
    var journal = await api('/workspace/journal');
    state.journal = journal.entries || [];
    renderJournal();
  }

  async function openFile(id) {
    try {
      var data = await api('/workspace/files/' + encodeURIComponent(id));
      state.currentId = data.file.id;
      state.currentName = data.file.name;
      state.dirty = false;
      el('pc-editor-name').value = data.file.name;
      el('pc-editor').value = data.file.content || '';
      el('pc-console').textContent = '';
      setStatus('Fichier ouvert : ' + data.file.name);
      renderFiles();
    } catch (error) { setStatus(error.message, true); }
  }

  function newFile() {
    state.currentId = null;
    state.currentName = '';
    state.dirty = false;
    el('pc-editor-name').value = 'script.js';
    el('pc-editor').value = 'console.log("Bonjour depuis ton PC Nexus AI");\n';
    el('pc-console').textContent = '';
    setStatus('Nouveau fichier : nomme-le, écris ton code, puis Enregistrer.');
    renderFiles();
    el('pc-editor-name').focus();
  }

  async function saveFile() {
    var name = el('pc-editor-name').value.trim();
    var content = el('pc-editor').value;
    try {
      var data = state.currentId
        ? await api('/workspace/files/' + encodeURIComponent(state.currentId), {
            method: 'PUT', body: JSON.stringify({ name: name, content: content }) })
        : await api('/workspace/files', {
            method: 'POST', body: JSON.stringify({ name: name, content: content }) });
      state.currentId = data.file.id;
      state.currentName = data.file.name;
      state.dirty = false;
      setStatus('Enregistré : ' + data.file.name + ' (' + formatSize(data.file.size) + ')');
      await refresh();
      return data.file;
    } catch (error) {
      setStatus(error.message, true);
      return null;
    }
  }

  // Confirmation explicite, dans l'interface, avant toute suppression.
  function confirmDelete(file) {
    var box = el('pc-confirm');
    el('pc-confirm-text').textContent =
      'Supprimer définitivement « ' + file.name + ' » de ton PC ?';
    box.classList.remove('hidden');
    el('pc-confirm-yes').onclick = async function () {
      box.classList.add('hidden');
      try {
        await api('/workspace/files/' + encodeURIComponent(file.id) + '?confirm=true',
          { method: 'DELETE' });
        if (state.currentId === file.id) newFile();
        setStatus('Supprimé : ' + file.name);
        await refresh();
      } catch (error) { setStatus(error.message, true); }
    };
    el('pc-confirm-no').onclick = function () { box.classList.add('hidden'); };
  }

  function reportJournal(action, fileName, detail) {
    api('/workspace/journal', {
      method: 'POST',
      body: JSON.stringify({ action: action, fileName: fileName || '', detail: detail || '' }),
    }).then(function () {
      return api('/workspace/journal');
    }).then(function (data) {
      state.journal = data.entries || [];
      renderJournal();
    }).catch(function () { /* le journal ne bloque jamais l'action */ });
  }

  // Exécution dans un Worker isolé, terminé après RUN_TIMEOUT_MS.
  function runCode(code, fileName) {
    return new Promise(function (resolve) {
      var worker;
      try {
        worker = new Worker('js/pc-worker.js');
      } catch (error) {
        resolve({ ok: false, output: '', error: 'Worker indisponible dans ce navigateur.' });
        return;
      }
      var settled = false;
      var timer = setTimeout(function () {
        if (settled) return;
        settled = true;
        worker.terminate();
        resolve({
          ok: false, timeout: true, output: '',
          error: 'Délai dépassé : exécution coupée après ' + (RUN_TIMEOUT_MS / 1000) + ' secondes.',
        });
      }, RUN_TIMEOUT_MS);
      worker.onmessage = function (event) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        worker.terminate();
        resolve(event.data || { ok: false, output: '', error: 'Réponse vide du bac à sable.' });
      };
      worker.onerror = function (event) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        worker.terminate();
        resolve({ ok: false, output: '', error: event.message || 'Erreur du bac à sable.' });
      };
      worker.postMessage({ code: String(code || ''), fileName: fileName || '' });
    });
  }

  async function runEditor() {
    if (state.running) return;
    state.running = true;
    var consoleNode = el('pc-console');
    consoleNode.textContent = 'Exécution dans le bac à sable…';
    var name = el('pc-editor-name').value.trim();
    var result = await runCode(el('pc-editor').value, name);
    state.running = false;
    var text = result.output || '';
    if (result.error) text += (text ? '\n' : '') + result.error;
    consoleNode.textContent = text || '(aucune sortie)';
    consoleNode.classList.toggle('pc-console-error', !result.ok);
    reportJournal(
      result.timeout ? 'code_run_timeout' : (result.ok ? 'code_run' : 'code_run_error'),
      name, result.ok ? 'OK' : String(result.error || '').slice(0, 120));
  }

  // ---- Actions proposées par le modèle ---------------------------
  function parseActions(text) {
    var hit = String(text || '').match(/```nexus-pc-actions\s*([\s\S]*?)```/i);
    if (!hit) return [];
    try {
      var data = JSON.parse(hit[1].trim());
      var actions = Array.isArray(data.actions) ? data.actions : [];
      return actions.filter(function (a) {
        return a && ['create_file', 'update_file', 'run_js'].includes(a.type) &&
          (a.type === 'run_js' ? typeof a.code === 'string'
            : typeof a.name === 'string' && typeof a.content === 'string');
      }).slice(0, 5);
    } catch (e) { return []; }
  }

  async function applyAction(action, button) {
    button.disabled = true;
    try {
      if (action.type === 'run_js') {
        openPanel();
        el('pc-editor-name').value = action.name || 'script.js';
        el('pc-editor').value = action.code;
        await runEditor();
        button.textContent = 'Exécuté, voir la console du PC';
        return;
      }
      var existing = state.files.find(function (f) {
        return f.name.toLowerCase() === String(action.name).toLowerCase();
      });
      var data;
      if (action.type === 'update_file' && existing) {
        data = await api('/workspace/files/' + encodeURIComponent(existing.id), {
          method: 'PUT',
          body: JSON.stringify({ name: action.name, content: action.content }) });
      } else {
        data = await api('/workspace/files', {
          method: 'POST',
          body: JSON.stringify({ name: action.name, content: action.content }) });
      }
      button.textContent = 'Fait : ' + data.file.name + ' enregistré dans ton PC';
      await refresh();
      await openFile(data.file.id);
    } catch (error) {
      button.disabled = false;
      button.textContent = 'Échec : ' + error.message;
    }
  }

  // Appelé par app.js après chaque réponse du modèle : affiche des
  // boutons de confirmation, n'applique rien tout seul.
  function offerActions(message, messageNode) {
    var actions = parseActions(message);
    if (!actions.length || !messageNode) return;
    var box = document.createElement('div');
    box.className = 'pc-action-proposals';
    var title = document.createElement('strong');
    title.textContent = 'Actions PC proposées, à confirmer :';
    box.appendChild(title);
    actions.forEach(function (action) {
      var button = document.createElement('button');
      button.type = 'button';
      button.className = 'pc-action-btn';
      button.textContent = action.type === 'run_js'
        ? 'Exécuter le code proposé dans le bac à sable'
        : (action.type === 'update_file' ? 'Mettre à jour ' : 'Créer ') +
          action.name + ' dans mon PC';
      button.addEventListener('click', function () { applyAction(action, button); });
      box.appendChild(button);
    });
    messageNode.appendChild(box);
    reportJournal('action_proposed', actions[0].name || '',
      actions.length + ' action(s) proposée(s)');
    refresh().catch(function () {});
  }

  function openPanel() {
    var panel = el('pc-panel');
    if (!panel) return;
    panel.classList.remove('hidden');
    if (window.innerWidth <= 768 && typeof closeSidebarMobile === 'function') {
      closeSidebarMobile();
    }
    refresh().catch(function (error) { setStatus(error.message, true); });
  }

  function closePanel() {
    el('pc-panel')?.classList.add('hidden');
  }

  function init() {
    if (!el('pc-panel')) return;
    el('pc-open-btn')?.addEventListener('click', openPanel);
    el('pc-close-btn')?.addEventListener('click', closePanel);
    el('pc-new-btn')?.addEventListener('click', newFile);
    el('pc-save-btn')?.addEventListener('click', saveFile);
    el('pc-run-btn')?.addEventListener('click', runEditor);
    el('pc-refresh-btn')?.addEventListener('click', function () {
      refresh().catch(function (error) { setStatus(error.message, true); });
    });
    el('pc-editor')?.addEventListener('input', function () { state.dirty = true; });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  window.NexusPC = {
    openPanel: openPanel, closePanel: closePanel,
    offerActions: offerActions, runCode: runCode, refresh: refresh,
  };
})();
