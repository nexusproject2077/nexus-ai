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
    sshServers: [], sshSelectedId: null, sshJournal: [],
    sshEncryptionConfigured: null, sshObservedFingerprint: '',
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


  // ---- Serveurs SSH, lecture seule -------------------------------
  function setSshStatus(text, isError) {
    var node = el('ssh-status');
    if (!node) return;
    node.textContent = text || '';
    node.classList.toggle('ssh-status-error', !!isError);
  }

  function selectedSshServer() {
    return state.sshServers.find(function (sv) { return sv.id === state.sshSelectedId; }) || null;
  }

  var SSH_ACTION_LABELS = {
    server_added: 'Serveur ajouté', server_deleted: 'Serveur supprimé',
    fingerprint_pinned: 'Empreinte mémorisée', command_run: 'Commande SSH',
    command_refused: 'Commande refusée', command_error: 'Erreur SSH',
    host_key_mismatch: 'Empreinte d’hôte différente', connection_test: 'Test de connexion',
  };

  function renderSshJournal() {
    var list = el('ssh-journal');
    if (!list) return;
    list.replaceChildren();
    if (!state.sshJournal.length) {
      var empty = document.createElement('p');
      empty.className = 'pc-empty';
      empty.textContent = 'Aucune action SSH pour le moment.';
      list.appendChild(empty);
      return;
    }
    state.sshJournal.slice(0, 30).forEach(function (entry) {
      var row = document.createElement('div');
      row.className = 'pc-journal-row';
      var label = document.createElement('strong');
      label.textContent = SSH_ACTION_LABELS[entry.action] || entry.action;
      var detail = document.createElement('span');
      var when = entry.createdAt
        ? new Date(entry.createdAt).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
        : '';
      detail.textContent = [entry.serverName, entry.command,
        entry.exitCode === null || entry.exitCode === undefined ? '' : 'code ' + entry.exitCode,
        when].filter(Boolean).join(' · ');
      row.append(label, detail);
      list.appendChild(row);
    });
  }

  function renderSshServers() {
    var list = el('ssh-server-list');
    if (!list) return;
    list.replaceChildren();
    if (!state.sshServers.length) {
      var empty = document.createElement('p');
      empty.className = 'pc-empty';
      empty.textContent = state.sshEncryptionConfigured === false
        ? 'Connexion SSH pas encore activée côté serveur : la variable SSH_KEY_ENCRYPTION_SECRET doit être configurée dans Vercel, puis le backend redéployé.'
        : 'Aucun serveur pour le moment. Ajoute ton premier serveur ci-dessus, puis copie sa clé publique dans authorized_keys sur le serveur.';
      list.appendChild(empty);
      return;
    }
    state.sshServers.forEach(function (server) {
      var card = document.createElement('div');
      card.className = 'ssh-server' + (server.id === state.sshSelectedId ? ' active' : '');
      var head = document.createElement('div');
      head.className = 'ssh-server-head';
      var name = document.createElement('strong');
      name.textContent = server.name;
      var target = document.createElement('span');
      target.textContent = server.username + '@' + server.host + ':' + server.port;
      head.append(name, target);
      var meta = document.createElement('p');
      meta.className = 'ssh-server-meta';
      meta.textContent = 'Lecture seule · ' + (server.hostFingerprint
        ? 'empreinte d’hôte mémorisée'
        : 'empreinte d’hôte à mémoriser après le premier test') +
        (server.lastTestAt
          ? ' · dernier test ' + (server.lastTestOk ? 'réussi' : 'en échec')
          : ' · jamais testé');
      var keyLabel = document.createElement('p');
      keyLabel.className = 'ssh-server-meta';
      keyLabel.textContent = 'Clé publique à ajouter dans ~/.ssh/authorized_keys sur ce serveur :';
      var key = document.createElement('textarea');
      key.className = 'ssh-public-key';
      key.readOnly = true;
      key.value = server.publicKey || '';
      key.setAttribute('aria-label', 'Clé publique SSH de ' + server.name);
      var actions = document.createElement('div');
      actions.className = 'ssh-server-actions';
      var select = document.createElement('button');
      select.type = 'button';
      select.textContent = server.id === state.sshSelectedId ? 'Serveur sélectionné' : 'Sélectionner';
      select.addEventListener('click', function () {
        state.sshSelectedId = server.id;
        renderSshServers();
        setSshStatus('Serveur sélectionné : ' + server.name);
      });
      var copy = document.createElement('button');
      copy.type = 'button';
      copy.textContent = 'Copier la clé publique';
      copy.addEventListener('click', async function () {
        try {
          await navigator.clipboard.writeText(server.publicKey || '');
          setSshStatus('Clé publique copiée. Colle-la dans ~/.ssh/authorized_keys sur ' + server.name + '.');
        } catch (e) {
          key.focus(); key.select();
          setSshStatus('Sélectionne la clé publique ci-dessus et copie-la manuellement.');
        }
      });
      var del = document.createElement('button');
      del.type = 'button';
      del.className = 'ssh-server-delete';
      del.textContent = 'Supprimer';
      del.setAttribute('aria-label', 'Supprimer le serveur ' + server.name);
      del.addEventListener('click', function () { confirmDeleteSshServer(server); });
      actions.append(select, copy, del);
      card.append(head, meta, keyLabel, key, actions);
      list.appendChild(card);
    });
  }

  async function refreshSsh() {
    var data = await api('/ssh/servers');
    state.sshServers = data.servers || [];
    state.sshEncryptionConfigured = data.encryptionConfigured;
    if (!selectedSshServer() && state.sshServers.length) {
      state.sshSelectedId = state.sshServers[0].id;
    }
    var preset = el('ssh-preset');
    if (preset && preset.options.length <= 1 && Array.isArray(data.commandExamples)) {
      data.commandExamples.forEach(function (command) {
        var option = document.createElement('option');
        option.value = command;
        option.textContent = command;
        preset.appendChild(option);
      });
    }
    renderSshServers();
    var journal = await api('/ssh/journal');
    state.sshJournal = journal.entries || [];
    renderSshJournal();
  }

  async function addSshServer() {
    try {
      var data = await api('/ssh/servers', {
        method: 'POST',
        body: JSON.stringify({
          name: el('ssh-name').value.trim(),
          host: el('ssh-host').value.trim(),
          port: el('ssh-port').value,
          username: el('ssh-username').value.trim(),
          hostFingerprint: el('ssh-fingerprint').value.trim(),
        }),
      });
      state.sshSelectedId = data.server.id;
      setSshStatus('Serveur ajouté : ' + data.server.name +
        '. Copie sa clé publique dans ~/.ssh/authorized_keys sur le serveur, puis teste la connexion.');
      await refreshSsh();
    } catch (error) { setSshStatus(error.message, true); }
  }

  function confirmDeleteSshServer(server) {
    var box = el('ssh-confirm');
    el('ssh-confirm-text').textContent =
      'Supprimer « ' + server.name + ' » de Nexus AI ? Sa clé privée chiffrée sera détruite. Pense aussi à retirer sa clé publique de authorized_keys sur le serveur.';
    box.classList.remove('hidden');
    el('ssh-confirm-yes').textContent = 'Oui, supprimer';
    el('ssh-confirm-yes').onclick = async function () {
      box.classList.add('hidden');
      try {
        await api('/ssh/servers/' + encodeURIComponent(server.id) + '?confirm=true',
          { method: 'DELETE' });
        if (state.sshSelectedId === server.id) state.sshSelectedId = null;
        setSshStatus('Serveur supprimé : ' + server.name);
        await refreshSsh();
      } catch (error) { setSshStatus(error.message, true); }
    };
    el('ssh-confirm-no').onclick = function () { box.classList.add('hidden'); };
  }

  // Confirmation en clair avant toute connexion : serveur et
  // commande exacte affichés, rien ne part sans le clic.
  function confirmSshRun(isTest) {
    var server = selectedSshServer();
    if (!server) {
      setSshStatus('Ajoute ou sélectionne d’abord un serveur SSH.', true);
      return;
    }
    var command = isTest ? 'whoami' : el('ssh-command').value.trim();
    if (!command) {
      setSshStatus('Écris une commande de lecture seule, par exemple uptime.', true);
      return;
    }
    var box = el('ssh-confirm');
    var text = el('ssh-confirm-text');
    text.replaceChildren();
    text.append(document.createTextNode(
      (isTest ? 'Tester la connexion à ' : 'Exécuter sur ') +
      server.name + ' (' + server.username + '@' + server.host + ') : '));
    var code = document.createElement('code');
    code.textContent = command;
    text.append(code, document.createTextNode(' ? Lecture seule, rien ne sera modifié.'));
    box.classList.remove('hidden');
    el('ssh-confirm-yes').textContent = 'Oui, exécuter';
    el('ssh-confirm-yes').onclick = function () {
      box.classList.add('hidden');
      runSsh(server, command, isTest);
    };
    el('ssh-confirm-no').onclick = function () { box.classList.add('hidden'); };
  }

  async function runSsh(server, command, isTest) {
    var output = el('ssh-output');
    output.textContent = 'Connexion SSH à ' + server.name + '…';
    output.classList.remove('pc-console-error');
    el('ssh-pin-btn')?.classList.add('hidden');
    try {
      var data = await api('/ssh/servers/' + encodeURIComponent(server.id) +
        (isTest ? '/test' : '/run'), {
        method: 'POST',
        body: JSON.stringify({ command: command, confirm: true }),
      });
      output.textContent = (data.output || '(aucune sortie)') +
        (data.truncated ? '\n[sortie tronquée]' : '') +
        '\n[code de sortie : ' + data.exitCode + ']';
      state.sshObservedFingerprint = data.observedFingerprint || '';
      if (state.sshObservedFingerprint && !data.fingerprintPinned) {
        el('ssh-pin-btn')?.classList.remove('hidden');
        setSshStatus('Connexion réussie. Empreinte d’hôte observée : ' +
          state.sshObservedFingerprint +
          '. Vérifie-la sur le serveur, puis mémorise-la pour refuser tout changement futur.');
      } else {
        setSshStatus(isTest
          ? 'Connexion SSH réussie sur ' + server.name + '.'
          : 'Commande exécutée sur ' + server.name + '.');
      }
      await refreshSsh();
    } catch (error) {
      output.textContent = error.message;
      output.classList.add('pc-console-error');
      setSshStatus(error.message, true);
      refreshSsh().catch(function () {});
    }
  }

  async function pinSshFingerprint() {
    var server = selectedSshServer();
    if (!server || !state.sshObservedFingerprint) return;
    try {
      await api('/ssh/servers/' + encodeURIComponent(server.id) + '/fingerprint', {
        method: 'PUT',
        body: JSON.stringify({ fingerprint: state.sshObservedFingerprint, confirm: true }),
      });
      el('ssh-pin-btn')?.classList.add('hidden');
      setSshStatus('Empreinte mémorisée pour ' + server.name +
        '. Si elle change, la connexion sera refusée.');
      await refreshSsh();
    } catch (error) { setSshStatus(error.message, true); }
  }

  // ---- Actions proposées par le modèle ---------------------------
  function parseActions(text) {
    var found = [];
    var pcHit = String(text || '').match(/```nexus-pc-actions\s*([\s\S]*?)```/i);
    if (pcHit) {
      try {
        var pcData = JSON.parse(pcHit[1].trim());
        found = found.concat((Array.isArray(pcData.actions) ? pcData.actions : [])
          .filter(function (a) {
            return a && ['create_file', 'update_file', 'run_js'].includes(a.type) &&
              (a.type === 'run_js' ? typeof a.code === 'string'
                : typeof a.name === 'string' && typeof a.content === 'string');
          }));
      } catch (e) { /* bloc illisible ignoré */ }
    }
    var sshHit = String(text || '').match(/```nexus-ssh-actions\s*([\s\S]*?)```/i);
    if (sshHit) {
      try {
        var sshData = JSON.parse(sshHit[1].trim());
        found = found.concat((Array.isArray(sshData.actions) ? sshData.actions : [])
          .filter(function (a) {
            return a && a.type === 'ssh_run' &&
              typeof a.server === 'string' && typeof a.command === 'string';
          }));
      } catch (e) { /* bloc illisible ignoré */ }
    }
    return found.slice(0, 5);
  }

  async function applyAction(action, button) {
    if (action.type === 'ssh_run') {
      openPanel();
      try { await refreshSsh(); } catch (e) { /* statut affiché dans le panneau */ }
      var server = state.sshServers.find(function (sv) {
        return sv.name.toLowerCase() === String(action.server).toLowerCase();
      });
      if (!server) {
        setSshStatus('Serveur « ' + action.server + ' » introuvable dans tes serveurs SSH. Ajoute-le ci-dessus d’abord.', true);
        button.textContent = 'Serveur introuvable, voir le panneau SSH';
        return;
      }
      state.sshSelectedId = server.id;
      renderSshServers();
      el('ssh-command').value = action.command;
      button.textContent = 'Commande prête dans le panneau SSH, à confirmer';
      confirmSshRun(false);
      return;
    }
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
    title.textContent = 'Actions proposées, à confirmer :';
    box.appendChild(title);
    actions.forEach(function (action) {
      var button = document.createElement('button');
      button.type = 'button';
      button.className = 'pc-action-btn';
      button.textContent = action.type === 'ssh_run'
        ? 'Vérifier « ' + action.command + ' » sur ' + action.server + ' (SSH lecture seule)'
        : action.type === 'run_js'
          ? 'Exécuter le code proposé dans le bac à sable'
          : (action.type === 'update_file' ? 'Mettre à jour ' : 'Créer ') +
            action.name + ' dans mon PC';
      button.addEventListener('click', function () { applyAction(action, button); });
      box.appendChild(button);
    });
    messageNode.appendChild(box);
    reportJournal('action_proposed', actions[0].name || actions[0].server || '',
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
    refreshSsh().catch(function (error) { setSshStatus(error.message, true); });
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
    el('ssh-add-btn')?.addEventListener('click', addSshServer);
    el('ssh-test-btn')?.addEventListener('click', function () { confirmSshRun(true); });
    el('ssh-run-btn')?.addEventListener('click', function () { confirmSshRun(false); });
    el('ssh-pin-btn')?.addEventListener('click', pinSshFingerprint);
    el('ssh-preset')?.addEventListener('change', function (event) {
      if (event.target.value) el('ssh-command').value = event.target.value;
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  window.NexusPC = {
    openPanel: openPanel, closePanel: closePanel,
    offerActions: offerActions, runCode: runCode, refresh: refresh, refreshSsh: refreshSsh,
  };
})();
