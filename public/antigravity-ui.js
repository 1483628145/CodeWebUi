import { codexIcon } from './codex-icons.js';

const $ = selector => document.querySelector(selector);

async function api(path, options) {
  const response = await fetch(`/api/antigravity/${path}`, { cache: 'no-store', ...options });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Antigravity request failed (${response.status})`);
  return data;
}

export function createAntigravityUI({ renderItem, removeItem, clearAttachments, takeAttachments, restoreAttachments, hasAttachments, getCwd, getHome, openSettings, onCodex, onNewProjectChat, onWorkspaceChange, onTerminalSync, newChatLabel, translate = message => message }) {
  const t = message => translate(message);
  const state = { provider: 'codex', sessions: [], active: null, models: [], busy: false, queue: [], currentTurnId: null };
  const EXPANSION_KEY = 'codex-webui-antigravity-project-expansion';
  const projectExpansion = (() => {
    try { return JSON.parse(localStorage.getItem(EXPANSION_KEY) || '{}'); }
    catch { return {}; }
  })();
  const saveProjectExpansion = () => localStorage.setItem(EXPANSION_KEY, JSON.stringify(projectExpansion));
  const list = document.createElement('div');
  list.id = 'antigravityThreadList';
  list.className = 'thread-list';
  list.hidden = true;
  $('#threadList').after(list);

  const conversation = document.createElement('section');
  conversation.id = 'antigravityConversation';
  conversation.className = 'conversation';
  conversation.hidden = true;
  $('#conversation').after(conversation);

  const deleteProjectDialog = document.createElement('dialog');
  deleteProjectDialog.id = 'antigravityDeleteProjectDialog';
  deleteProjectDialog.className = 'permission-confirm-dialog';
  deleteProjectDialog.setAttribute('aria-labelledby', 'antigravityDeleteProjectTitle');
  deleteProjectDialog.innerHTML = '<form method="dialog" class="permission-confirm-card"><div class="permission-confirm-head"><span class="icon-slot">' + codexIcon('triangleAlert') + '</span><div><strong id="antigravityDeleteProjectTitle"></strong><p id="antigravityDeleteProjectDescription"></p><small id="antigravityDeleteProjectStatus" role="status"></small></div></div><div class="permission-confirm-actions"><button value="cancel"></button><button type="button" class="danger" id="confirmAntigravityDeleteProject"></button></div></form>';
  document.body.append(deleteProjectDialog);
  let pendingDeleteProjectKey = null;
  const deleteProjectButton = deleteProjectDialog.querySelector('#confirmAntigravityDeleteProject');
  function requestProjectDelete(key) {
    if (key === '__tasks__') return;
    pendingDeleteProjectKey = key;
    const name = projectName(key);
    const sessions = state.sessions.filter(session => projectKey(session) === key);
    deleteProjectDialog.querySelector('#antigravityDeleteProjectTitle').textContent = t('Delete all chats in this project?');
    deleteProjectDialog.querySelector('#antigravityDeleteProjectDescription').textContent = t('Project delete warning').replace('{project}', name);
    const hasBusySessions = sessions.some(session => session.busy);
    deleteProjectDialog.querySelector('#antigravityDeleteProjectStatus').textContent = hasBusySessions ? t('Stop active Antigravity chats before deleting project conversations.') : '';
    deleteProjectButton.textContent = t('Delete all chats');
    deleteProjectButton.disabled = hasBusySessions;
    deleteProjectDialog.querySelector('[value="cancel"]').textContent = t('Cancel');
    deleteProjectDialog.showModal();
  }
  deleteProjectButton.onclick = async () => {
    const key = pendingDeleteProjectKey;
    if (!key) return;
    const sessions = state.sessions.filter(session => projectKey(session) === key);
    if (sessions.some(session => session.busy)) {
      deleteProjectDialog.querySelector('#antigravityDeleteProjectStatus').textContent = t('Stop active Antigravity chats before deleting project conversations.');
      deleteProjectButton.disabled = true;
      return;
    }
    deleteProjectButton.disabled = true;
    deleteProjectButton.textContent = t('Deleting…');
    deleteProjectDialog.querySelector('#antigravityDeleteProjectStatus').textContent = '';
    const activeWillBeDeleted = sessions.some(session => session.id === state.active?.id);
    try {
      for (const session of sessions) await api(`sessions/${session.id}`, { method: 'DELETE' });
      deleteProjectDialog.close();
      pendingDeleteProjectKey = null;
      await refreshSessions();
      if (activeWillBeDeleted) startNew();
    } catch (error) {
      deleteProjectDialog.querySelector('#antigravityDeleteProjectStatus').textContent = `${t('Could not delete project chats')}: ${error.message}`;
      deleteProjectButton.disabled = false;
      deleteProjectButton.textContent = t('Delete all chats');
      await refreshSessions();
    }
  };
  deleteProjectDialog.addEventListener('close', () => { pendingDeleteProjectKey = null; });

  const modelPicker = document.createElement('div');
  modelPicker.id = 'antigravityModelPicker';
  modelPicker.className = 'model-picker composer-model-control';
  modelPicker.innerHTML = `<button type="button" class="composer-text-button model-trigger" id="antigravityModelButton" aria-haspopup="menu" aria-expanded="false"><span class="antigravity-model-label">Loading models…</span><span class="icon-slot chevron">${codexIcon('chevronDown')}</span></button><div class="model-menu" id="antigravityModelMenu" role="menu" hidden></div>`;
  modelPicker.hidden = true;
  $('#modelPicker').after(modelPicker);
  const modelButton = modelPicker.querySelector('#antigravityModelButton');
  const modelMenu = modelPicker.querySelector('#antigravityModelMenu');
  state.selectedModel = localStorage.getItem('codex-webui-antigravity-model') || '';
  const effortOrder = ['low', 'medium', 'high', 'xhigh', 'max'];
  const effortLabels = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra High', max: 'Max' };
  function modelEffort(model) {
    const slug = /-(low|medium|high|xhigh|max)$/.exec(model.id)?.[1];
    if (slug) return slug;
    const label = /\((low|medium|high|xhigh|max)\)$/i.exec(model.label)?.[1];
    return label?.toLowerCase() || 'default';
  }
  function modelFamily(model) { return model?.id.replace(/-(low|medium|high|xhigh|max)$/, '') || ''; }
  function applyDefaultSelection() {
    const family = localStorage.getItem('codex-webui-default-model-antigravity');
    if (!family || !state.models.length) return false;
    const candidates = state.models.filter(model => modelFamily(model) === family);
    if (!candidates.length) return false;
    const preferredEffort = localStorage.getItem('codex-webui-default-effort-antigravity');
    const selected = candidates.find(model => modelEffort(model) === preferredEffort) || candidates[0];
    state.selectedModel = selected.id;
    state.selectedEffort = modelEffort(selected);
    localStorage.setItem('codex-webui-antigravity-model', selected.id);
    localStorage.setItem('codex-webui-antigravity-effort', state.selectedEffort);
    syncModelButton();
    return true;
  }
  state.selectedEffort = localStorage.getItem('codex-webui-antigravity-effort') || '';
  modelButton.onclick = () => {
    modelMenu.hidden = !modelMenu.hidden;
    modelButton.setAttribute('aria-expanded', String(!modelMenu.hidden));
    if (!modelMenu.hidden) {
      if (!state.models.length) {
        modelMenu.innerHTML = '<div class="model-menu-view"><div class="model-menu-title-row"><div class="model-menu-title">Models unavailable</div></div><button type="button" class="model-effort-row" id="retryAntigravityModels">Retry model loading</button></div>';
        modelMenu.querySelector('#retryAntigravityModels').onclick = () => void refreshModels().then(renderModelMenuMain).catch(error => { modelMenu.querySelector('.model-menu-title').textContent = error.message; });
      } else renderModelMenuMain();
    }
  };

  const permissionPicker = document.createElement('div');
  permissionPicker.id = 'antigravityPermissionPicker';
  permissionPicker.className = 'permission-picker';
  permissionPicker.hidden = true;
  permissionPicker.innerHTML = `<button type="button" class="composer-text-button approval-control" id="antigravityPermissionButton" aria-haspopup="menu" aria-expanded="false">${codexIcon('shield')}<span class="control-label">Restricted</span><span class="icon-slot chevron">${codexIcon('chevronDown')}</span></button><div class="permission-menu" id="antigravityPermissionMenu" role="menu" hidden><div class="permission-options"></div></div>`;
  $('#permissionPicker').after(permissionPicker);
  const permissionButton = permissionPicker.querySelector('#antigravityPermissionButton');
  const permissionMenu = permissionPicker.querySelector('#antigravityPermissionMenu');
  let fullAccessVisible = localStorage.getItem('codex-webui-permission-full-access') !== 'false';
  state.permissionMode = fullAccessVisible && localStorage.getItem('codex-webui-antigravity-permission') === 'full' ? 'full' : 'restricted';

  const fullAccessDialog = document.createElement('dialog');
  fullAccessDialog.id = 'antigravityFullAccessDialog';
  fullAccessDialog.className = 'permission-confirm-dialog';
  fullAccessDialog.setAttribute('aria-labelledby', 'antigravityFullAccessTitle');
  fullAccessDialog.innerHTML = '<form method="dialog" class="permission-confirm-card"><div class="permission-confirm-head"><div><strong id="antigravityFullAccessTitle">Turn on Antigravity Full Access?</strong><p>Antigravity will run without its terminal sandbox and automatically approve file changes and commands as the server user.</p></div></div><div class="permission-confirm-actions"><button value="cancel">Cancel</button><button type="button" class="danger" id="confirmAntigravityFullAccess">Confirm</button></div></form>';
  document.body.append(fullAccessDialog);
  fullAccessDialog.querySelector('#confirmAntigravityFullAccess').onclick = () => {
    setPermissionMode('full');
    fullAccessDialog.close();
  };
  permissionButton.onclick = () => {
    permissionMenu.hidden = !permissionMenu.hidden;
    permissionButton.setAttribute('aria-expanded', String(!permissionMenu.hidden));
    if (!permissionMenu.hidden) renderPermissionMenu();
  };

  const quota = document.createElement('div');
  quota.id = 'antigravityQuota';
  quota.className = 'antigravity-quota';
  quota.hidden = true;
  quota.innerHTML = '<div class="antigravity-quota-heading"><strong>Antigravity quota</strong><button type="button" aria-label="Refresh Antigravity quota" title="Refresh quota">↻</button></div><div class="antigravity-quota-content">Loading quota…</div>';
  $('#sidebarUsage').closest('.sidebar-footer-row').before(quota);
  quota.querySelector('button').onclick = () => void refreshUsage(true);

  const settingsButton = document.createElement('button');
  settingsButton.id = 'antigravitySettingsButton';
  settingsButton.type = 'button';
  settingsButton.className = 'account-button';
  settingsButton.hidden = true;
  settingsButton.setAttribute('aria-label', 'Open settings');
  settingsButton.innerHTML = `<span class="account-avatar account-settings-icon">${codexIcon('wrench')}</span><span class="account-button-copy"><strong>Settings</strong></span>`;
  $('#accountButton').after(settingsButton);
  settingsButton.onclick = () => {
    if (openSettings) openSettings('general-settings');
    else $('#sidebarHelpSettings')?.click();
  };

  const menu = document.createElement('div');
  menu.id = 'providerMenu';
  menu.className = 'provider-menu';
  menu.hidden = true;
  menu.innerHTML = '<button type="button" data-provider="codex">Codex</button><button type="button" data-provider="antigravity">Antigravity</button>';
  $('#productModeButton').after(menu);
  $('#productModeButton').onclick = event => {
    event.stopPropagation();
    menu.hidden = !menu.hidden;
    $('#productModeButton').setAttribute('aria-expanded', String(!menu.hidden));
  };
  for (const button of menu.querySelectorAll('button')) button.onclick = () => void setProvider(button.dataset.provider);
  document.addEventListener('click', event => {
    if (!menu.contains(event.target) && !$('#productModeButton').contains(event.target)) {
      menu.hidden = true;
      $('#productModeButton').setAttribute('aria-expanded', 'false');
    }
  });

  function isActive() { return state.provider === 'antigravity'; }
  function closeMenu() { menu.hidden = true; $('#productModeButton').setAttribute('aria-expanded', 'false'); }
  function selectedModel() { return state.selectedModel; }
  function closeModelMenu() { modelMenu.hidden = true; modelButton.setAttribute('aria-expanded', 'false'); }
  function syncModelButton() {
    modelPicker.querySelector('.antigravity-model-label').textContent = state.models.find(model => model.id === state.selectedModel)?.label || 'Select model';
  }
  function renderModelMenuMain() {
    modelMenu.innerHTML = '<div class="model-menu-view model-menu-view-main"><div class="model-menu-title-row"><div class="model-menu-title">Reasoning</div></div><div class="model-menu-list antigravity-effort-list" data-antigravity-efforts></div><div class="model-menu-separator"></div><div class="model-menu-title-row"><div class="model-menu-title">Model</div></div><div class="model-menu-list model-list antigravity-model-list"></div></div>';
    const efforts = [...new Set(state.models.map(modelEffort))].sort((a, b) => effortOrder.indexOf(a) - effortOrder.indexOf(b));
    const list = modelMenu.querySelector('[data-antigravity-efforts]');
    for (const effort of efforts) {
      const button = document.createElement('button'); button.type = 'button'; button.className = 'model-effort-row';
      button.setAttribute('aria-checked', String(effort === state.selectedEffort));
      const label = document.createElement('span'); label.textContent = effortLabels[effort] || effort;
      const check = document.createElement('span'); check.className = 'model-check';
      if (effort === state.selectedEffort) check.innerHTML = codexIcon('check');
      button.append(label, check); button.onclick = () => chooseEffort(effort); list.append(button);
    }
    const options = modelMenu.querySelector('.model-list');
    const candidates = state.models.filter(model => modelEffort(model) === state.selectedEffort);
    for (const model of (candidates.length ? candidates : state.models)) {
      const option = document.createElement('button');
      option.type = 'button';
      option.className = 'model-option';
      option.role = 'menuitemradio';
      option.setAttribute('aria-checked', String(model.id === state.selectedModel));
      const copy = document.createElement('span');
      copy.className = 'model-option-copy';
      const name = document.createElement('strong');
      name.textContent = model.label;
      copy.append(name);
      const check = document.createElement('span');
      check.className = 'model-check';
      if (model.id === state.selectedModel) check.innerHTML = codexIcon('check');
      option.append(copy, check);
      option.onclick = () => {
        state.selectedModel = model.id;
        state.selectedEffort = modelEffort(model);
        localStorage.setItem('codex-webui-antigravity-model', model.id);
        localStorage.setItem('codex-webui-antigravity-effort', state.selectedEffort);
        syncModelButton();
        closeModelMenu();
        void warmWorker().catch(() => {});
      };
      options.append(option);
    }
  }
  function chooseEffort(effort) {
    state.selectedEffort = effort;
    localStorage.setItem('codex-webui-antigravity-effort', effort);
    const current = state.models.find(model => model.id === state.selectedModel);
    const family = current?.id.replace(/-(low|medium|high|xhigh|max)$/, '');
    const matched = state.models.find(model => model.id === `${family}-${effort}`)
      || state.models.find(model => modelEffort(model) === effort);
    if (matched && matched.id !== state.selectedModel) {
      state.selectedModel = matched.id;
      localStorage.setItem('codex-webui-antigravity-model', matched.id);
      void warmWorker().catch(() => {});
    }
    syncModelButton(); renderModelMenuMain();
  }
  function closePermissionMenu() { permissionMenu.hidden = true; permissionButton.setAttribute('aria-expanded', 'false'); }
  function syncPermissionButton() {
    permissionButton.querySelector('.control-label').textContent = state.permissionMode === 'full' ? 'Full access' : 'Restricted';
    permissionButton.dataset.mode = state.permissionMode;
  }
  function setPermissionMode(mode) {
    state.permissionMode = mode;
    localStorage.setItem('codex-webui-antigravity-permission', mode);
    syncPermissionButton();
    closePermissionMenu();
    void warmWorker().catch(() => {});
  }
  function setFullAccessVisible(enabled) {
    fullAccessVisible = Boolean(enabled);
    if (!fullAccessVisible && state.permissionMode === 'full') setPermissionMode('restricted');
    if (!permissionMenu.hidden) renderPermissionMenu();
  }
  function renderPermissionMenu() {
    const options = permissionMenu.querySelector('.permission-options');
    options.replaceChildren();
    const items = [{ id: 'restricted', title: 'Restricted', description: 'Allow project edits in the CLI sandbox; other actions may be denied.', icon: 'shield' }];
    if (fullAccessVisible) items.push({ id: 'full', title: 'Full access', description: 'Run commands and edit files without approval or sandbox restrictions.', icon: 'terminal' });
    for (const item of items) {
      const option = document.createElement('button');
      option.type = 'button';
      option.className = 'permission-option';
      option.role = 'menuitemradio';
      option.setAttribute('aria-checked', String(state.permissionMode === item.id));
      option.innerHTML = `<span class="permission-option-icon">${codexIcon(item.icon)}</span><span class="permission-option-copy"><strong>${item.title}</strong><small>${item.description}</small></span><span class="permission-option-check">${state.permissionMode === item.id ? codexIcon('check') : ''}</span>`;
      option.onclick = () => {
        closePermissionMenu();
        if (item.id === 'full' && state.permissionMode !== 'full') fullAccessDialog.showModal();
        else setPermissionMode(item.id);
      };
      options.append(option);
    }
  }
  syncPermissionButton();
  document.addEventListener('click', event => {
    if (!modelPicker.contains(event.target)) closeModelMenu();
    if (!permissionPicker.contains(event.target)) closePermissionMenu();
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') { closeModelMenu(); closePermissionMenu(); }
  });
  function syncButton() {
    if (!isActive()) return;
    const button = $('#sendButton');
    const hasQueuedText = Boolean($('#prompt').value.trim()) || Boolean(hasAttachments?.());
    const stopping = state.busy && !hasQueuedText;
    button.dataset.submitMode = stopping ? 'stop' : 'send';
    button.classList.toggle('stop', stopping);
    button.title = stopping ? 'Stop Antigravity' : state.busy ? 'Queue message' : 'Send message';
    button.setAttribute('aria-label', button.title);
    button.textContent = stopping ? '■' : '↑';
  }
  function updateHeader() {
    if (!isActive()) return;
    $('#threadTitle').textContent = state.active?.title || 'New Antigravity chat';
    $('#threadPath').textContent = state.active?.cwd || getCwd();
  }
  function shortPath(path = '') {
    const home = getHome?.() || '';
    return home && path.startsWith(home) ? `~${path.slice(home.length)}` : path;
  }
  function projectKey(session = {}) {
    return !session.cwd ? '__tasks__' : String(session.cwd).replace(/\/+$/, '');
  }
  function projectName(key) {
    const home = (getHome?.() || '').replace(/\/+$/, '');
    if (key === '__tasks__') return 'Tasks';
    if (home && key === home) return 'Home';
    return key.split('/').filter(Boolean).at(-1) || key;
  }
  function currentProjectKey() {
    const cwd = (state.active?.cwd || getCwd?.() || '').replace(/\/+$/, '');
    return cwd || '__tasks__';
  }
  function renderList() {
    const query = ($('#threadSearch').value || '').trim().toLowerCase();
    const groups = new Map();
    list.replaceChildren();
    for (const session of state.sessions) {
      if (query && !`${session.title} ${session.cwd || ''}`.toLowerCase().includes(query)) continue;
      const key = projectKey(session);
      const group = groups.get(key) || { key, sessions: [], createdAt: Infinity };
      group.sessions.push(session);
      const created = Number(session.createdAt || session.updatedAt) || 0;
      if (created > 0 && created < group.createdAt) group.createdAt = created;
      groups.set(key, group);
    }
    const currentKey = currentProjectKey();
    const ordered = [...groups.values()].sort((a, b) => (
      (Number.isFinite(b.createdAt) ? b.createdAt : 0) - (Number.isFinite(a.createdAt) ? a.createdAt : 0)
    ));
    for (const group of ordered) {
      const containsActive = group.sessions.some(session => session.id === state.active?.id);
      const expanded = Boolean(query) || (
        Object.hasOwn(projectExpansion, group.key)
          ? projectExpansion[group.key]
          : containsActive || group.key === currentKey
      );
      const section = document.createElement('section');
      section.className = 'sidebar-project-group';
      section.dataset.project = group.key;

      const headingWrap = document.createElement('div');
      headingWrap.className = 'sidebar-project-heading';
      const heading = document.createElement('button');
      heading.type = 'button';
      heading.className = 'sidebar-project-row';
      heading.setAttribute('aria-expanded', String(expanded));
      heading.title = group.key === '__tasks__' ? 'Tasks' : shortPath(group.key);
      heading.innerHTML = `${codexIcon(group.key === '__tasks__' ? 'messageSquare' : 'folderOpen')}<span class="sidebar-project-name"></span>${codexIcon('chevronRight', 'sidebar-project-chevron')}`;
      heading.querySelector('.sidebar-project-name').textContent = projectName(group.key);
      headingWrap.append(heading);
      if (group.key !== '__tasks__') {
        const removeProject = document.createElement('button');
        removeProject.type = 'button';
        removeProject.className = 'project-delete';
        removeProject.title = t('Delete all project chats');
        removeProject.setAttribute('aria-label', t('Delete all chats in project “{project}”').replace('{project}', projectName(group.key)));
        removeProject.innerHTML = codexIcon('trash');
        removeProject.onclick = event => { event.stopPropagation(); requestProjectDelete(group.key); };
        headingWrap.append(removeProject);
      }
      section.append(headingWrap);

      const threads = document.createElement('div');
      threads.className = `sidebar-project-threads${expanded ? ' expanded' : ''}`;
      threads.setAttribute('aria-hidden', String(!expanded));
      threads.style.setProperty('--sidebar-thread-count', String(group.sessions.length + 1));
      const newChat = document.createElement('button');
      newChat.type = 'button';
      newChat.className = 'sidebar-project-new-chat';
      newChat.innerHTML = codexIcon('plus');
      const newChatText = document.createElement('span');
      newChatText.textContent = newChatLabel?.() || 'New chat';
      newChat.append(newChatText);
      newChat.onclick = () => onNewProjectChat?.(group.key);
      threads.append(newChat);

      heading.onclick = () => {
        const next = heading.getAttribute('aria-expanded') !== 'true';
        projectExpansion[group.key] = next;
        saveProjectExpansion();
        heading.setAttribute('aria-expanded', String(next));
        threads.setAttribute('aria-hidden', String(!next));
        threads.classList.toggle('expanded', next);
      };

      for (const session of group.sessions) {
        const row = document.createElement('div');
        row.className = `thread-item${state.active?.id === session.id ? ' active' : ''}`;
        row.dataset.id = session.id;
        row.setAttribute('role', 'button');
        row.tabIndex = 0;
        row.title = [session.title, shortPath(session.cwd)].filter(Boolean).join(' — ');

        const spinner = document.createElement('span');
        spinner.className = 'turn-working-spinner thread-working-spinner';
        spinner.setAttribute('aria-hidden', 'true');
        spinner.hidden = !session.busy;

        const title = document.createElement('span');
        title.className = 'thread-name';
        title.textContent = session.title;

        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'thread-delete';
        remove.title = 'Remove chat from WebUI history';
        remove.setAttribute('aria-label', `Remove “${session.title}” from WebUI history`);
        remove.innerHTML = codexIcon('trash');
        remove.onkeydown = event => event.stopPropagation();
        remove.onclick = async event => {
          event.stopPropagation();
          if (!confirm(`Remove “${session.title}” from WebUI history?`)) return;
          try {
            await api(`sessions/${session.id}`, { method: 'DELETE' });
            if (state.active?.id === session.id) startNew();
            await refreshSessions();
          } catch (error) { showError(error.message); }
        };

        row.append(spinner, title, remove);
        row.onclick = event => {
          if (event.target.closest('.thread-delete')) return;
          void openSession(session.id);
        };
        row.onkeydown = event => {
          if (event.target.closest('.thread-delete')) return;
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            void openSession(session.id);
          }
        };
        threads.append(row);
      }

      section.append(threads);
      list.append(section);
    }
    if (!list.children.length) list.innerHTML = '<div class="list-state">No Antigravity chats</div>';
  }
  function showEmpty() {
    conversation.innerHTML = '<div class="empty-state"><h1>What can Antigravity help with?</h1><p>Choose a model, then describe your task.</p></div>';
  }
  function codexItem(item, turnId) { renderItem?.(item, turnId, conversation); }
  function clearThinking(turnId) { removeItem?.(`${turnId}:thinking`, turnId, conversation); }
  function agentItem(turnId, id, text, phase = 'final', status = 'completed') {
    codexItem({ id, type: 'agentMessage', phase, status, content: [{ type: 'text', text }] }, turnId);
  }
  function toolItem(step, turnId) {
    const status = step.state === 'ACTIVE' ? 'inProgress' : step.state === 'CANCELED' ? 'interrupted' : step.error ? 'failed' : 'completed';
    if (step.category === 'command') return {
      id: `${turnId}:${step.id}`, type: 'commandExecution', status, executionStatus: status,
      command: step.command || step.detail || step.label, output: step.output || step.error || '',
    };
    if (step.category === 'edit') return {
      id: `${turnId}:${step.id}`, type: 'fileChange', status,
      changes: step.detail ? [{ path: step.detail, diff: step.output || '' }] : [], output: step.error || '',
    };
    if (step.category === 'web') return { id: `${turnId}:${step.id}`, type: 'webSearch', status, query: step.detail || '', result: step.output || step.error || '' };
    return {
      id: `${turnId}:${step.id}`, type: 'dynamicToolCall', provider: 'antigravity', status,
      category: step.category, label: step.label, detail: step.detail || step.command || '', toolName: step.toolName,
      tool: step.toolName, arguments: { target: step.detail || step.command || '' }, result: step.output || step.error || '',
    };
  }
  function userContent(text, images = []) {
    return [
      ...(text ? [{ type: 'text', text }] : []),
      ...images.map(image => typeof image === 'string' ? { type: 'localImage', path: image } : { type: 'localImage', path: image.path, previewUrl: image.previewUrl }),
    ];
  }
  function renderConversation() {
    conversation.replaceChildren();
    if (!state.active?.messages?.length) { showEmpty(); return; }
    let turnId = null;
    for (const message of state.active.messages) {
      if (message.role === 'user') {
        turnId = `agy:${state.active.id}:${message.at}`;
        codexItem({ id: `${turnId}:user`, type: 'userMessage', content: userContent(message.text, message.images) }, turnId);
      } else if (message.role === 'assistant') {
        turnId ||= `agy:${state.active.id}:${message.at}`;
        const items = message.items || [];
        for (const item of items) {
          if (item.kind === 'tool') codexItem(toolItem(item, turnId), turnId);
          else if (item.kind === 'text') agentItem(turnId, `${turnId}:${item.id}`, item.text || '', item.phase || 'final', message.partial ? 'inProgress' : 'completed');
        }
        if (!items.some(item => item.kind === 'text') && message.text) agentItem(turnId, `${turnId}:assistant`, message.text);
      } else if (message.role === 'error') {
        turnId ||= `agy:${state.active.id}:${message.at}`;
        agentItem(turnId, `${turnId}:error`, message.text, 'final', 'failed');
      }
    }
    if (state.active.activeTurn) {
      const live = state.active.activeTurn;
      const liveTurn = `agy:${state.active.id}:active:${live.startedAt}`;
      for (const item of live.items || []) if (item.kind === 'tool') codexItem(toolItem(item, liveTurn), liveTurn);
      if (live.text) agentItem(liveTurn, `${liveTurn}:assistant`, live.text, 'commentary', 'inProgress');
      else codexItem({ id: `${liveTurn}:thinking`, type: 'reasoning', status: 'inProgress' }, liveTurn);
    }
  }
  function showError(message) {
    if (!isActive()) return;
    const turnId = state.currentTurnId || `agy:notice:${Date.now()}`;
    agentItem(turnId, `${turnId}:error:${Date.now()}`, message, 'final', 'failed');
  }
  async function refreshSessions() {
    try { state.sessions = (await api('sessions')).sessions || []; renderList(); }
    catch (error) { list.textContent = error.message; }
  }
  async function openSession(id) {
    if (state.busy) return;
    try {
      state.active = (await api(`sessions/${id}`)).session;
      localStorage.setItem('codex-webui-antigravity-session', id);
      if (state.models.some(item => item.id === state.active.model)) {
        state.selectedModel = state.active.model;
        state.selectedEffort = modelEffort(state.models.find(item => item.id === state.active.model));
        localStorage.setItem('codex-webui-antigravity-effort', state.selectedEffort);
        syncModelButton();
      }
      renderConversation(); renderList(); updateHeader();
      onWorkspaceChange?.(state.active?.cwd || null);
      document.body.classList.remove('mobile-sidebar-open');
    } catch (error) { showError(error.message); }
  }
  async function refreshModels() {
    const { models } = await api('models');
    state.models = models;
    const activeModel = state.active?.model;
    if (activeModel && models.some(item => item.id === activeModel)) state.selectedModel = activeModel;
    else if (!applyDefaultSelection()) {
      const saved = localStorage.getItem('codex-webui-antigravity-model');
      state.selectedModel = models.some(item => item.id === saved) ? saved : models[0]?.id || '';
    }
    state.selectedEffort = modelEffort(models.find(item => item.id === state.selectedModel) || models[0]);
    localStorage.setItem('codex-webui-antigravity-effort', state.selectedEffort);
    modelButton.disabled = false;
    syncModelButton();
  }
  async function refreshUsage(force = false) {
    if (!isActive()) return;
    const content = quota.querySelector('.antigravity-quota-content');
    try {
      const { groups } = await api(force ? 'usage?refresh=1' : 'usage');
      content.replaceChildren();
      for (const group of groups) {
        const section = document.createElement('section');
        const title = document.createElement('strong');
        title.textContent = group.name;
        section.append(title);
        for (const bucket of group.buckets) {
          const row = document.createElement('div');
          row.className = 'antigravity-quota-row';
          const label = document.createElement('span');
          label.textContent = bucket.window === '5h' ? '5 hours' : bucket.window === 'weekly' ? 'Weekly' : bucket.name;
          const value = document.createElement('span');
          value.textContent = bucket.remaining == null ? '—' : `${Math.round(bucket.remaining * 100)}% left`;
          if (bucket.resetTime) row.title = `Resets ${new Date(bucket.resetTime).toLocaleString()}`;
          row.append(label, value);
          section.append(row);
        }
        content.append(section);
      }
      if (!groups.length) content.textContent = 'Quota data unavailable';
    } catch (error) { content.textContent = error.message; }
  }
  function warmWorker() {
    if (!state.selectedModel) return Promise.resolve();
    return api('warm', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: state.active?.id || null, cwd: getCwd(), model: state.selectedModel, permissionMode: state.permissionMode }) });
  }
  async function setProvider(provider) {
    if (!['codex', 'antigravity'].includes(provider)) return;
    if (state.busy && provider !== 'antigravity') { showError('Stop the active Antigravity turn before switching.'); return; }
    state.provider = provider;
    localStorage.setItem('codex-webui-provider', provider);
    closeMenu();
    const agy = isActive();
    document.body.classList.toggle('antigravity-mode', agy);
    $('#productModeButton strong').textContent = agy ? 'Antigravity' : 'Codex';
    $('#productModeButton').setAttribute('aria-label', `Switch mode, current mode: ${agy ? 'Antigravity' : 'Codex'}`);
    $('#threadList').hidden = agy;
    list.hidden = !agy;
    $('#conversation').hidden = agy;
    conversation.hidden = !agy;
    $('#modelPicker').hidden = agy;
    modelPicker.hidden = !agy;
    permissionPicker.hidden = !agy;
    quota.hidden = !agy;
    settingsButton.hidden = !agy;
    if (agy) {
      if ($('#accountMenu')) $('#accountMenu').hidden = true;
      $('#accountButton')?.setAttribute('aria-expanded', 'false');
      document.body.classList.remove('summary-panel-open', 'side-panel-open');
      $('#sidePanel').hidden = true;
      $('#summaryPanel').hidden = true;
      $('#toggleSidePanel').setAttribute('aria-pressed', 'false');
      $('#toggleSidePanel').setAttribute('aria-expanded', 'false');
      if (!state.active) showEmpty();
      updateHeader();
      const [models] = await Promise.allSettled([refreshModels(), refreshSessions(), refreshUsage()]);
      if (models.status === 'rejected') {
        state.selectedModel = '';
        modelPicker.querySelector('.antigravity-model-label').textContent = 'Antigravity unavailable';
        modelButton.disabled = false;
        showError(models.reason?.message || String(models.reason));
      }
      if (!state.active) {
        const remembered = localStorage.getItem('codex-webui-antigravity-session');
        if (remembered && state.sessions.some(item => item.id === remembered)) await openSession(remembered);
      }
      void warmWorker().catch(() => {});
      $('#prompt').placeholder = 'Ask Antigravity to work in this project';
      syncButton();
    } else {
      closeModelMenu();
      closePermissionMenu();
      onCodex();
    }
  }
  function startNew() {
    state.active = null;
    localStorage.removeItem('codex-webui-antigravity-session');
    applyDefaultSelection();
    showEmpty(); renderList(); updateHeader();
    onTerminalSync?.();
    clearAttachments?.();
    $('#prompt').value = '';
    $('#prompt').focus();
  }
  async function submit() {
    const typed = $('#prompt').value.trim();
    if (state.busy) {
      const queuedImages = typed || hasAttachments?.() ? (takeAttachments?.() || []) : [];
      if (typed || queuedImages.length) {
        state.queue.push({ prompt: typed, images: queuedImages });
        $('#prompt').value = '';
        if (state.currentTurnId) codexItem({ id: `${state.currentTurnId}:queued`, type: 'reasoning', status: 'inProgress', summary: `${state.queue.length} message${state.queue.length === 1 ? '' : 's'} queued` }, state.currentTurnId);
        syncButton();
        return;
      }
      if (state.active?.id) await api('cancel', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: state.active.id }) }).catch(error => showError(error.message));
      return;
    }
    const prompt = typed;
    const images = takeAttachments?.() || [];
    if ((!prompt && !images.length) || !selectedModel()) { restoreAttachments?.(images); return; }
    if (!state.active) conversation.replaceChildren();
    $('#prompt').value = '';
    const turnId = `agy:${state.active?.id || 'new'}:${Date.now()}`;
    state.currentTurnId = turnId;
    codexItem({ id: `${turnId}:user`, type: 'userMessage', content: userContent(prompt, images) }, turnId);
    state.busy = true;
    syncButton();
    let text = '', completed = false;
    const liveTextByStep = new Map();
    try {
      const response = await fetch('/api/antigravity/turn', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: state.active?.id || null, cwd: getCwd(), model: selectedModel(), permissionMode: state.permissionMode, prompt, images: images.map(image => image.path) }),
      });
      if (!response.ok || !response.body) throw new Error(`Antigravity request failed (${response.status})`);
      const reader = response.body.getReader(), decoder = new TextDecoder();
      let buffer = '';
      let streamError = '';
      const consume = block => {
        const type = /^event: ([^\r\n]+)/m.exec(block)?.[1];
        const dataLine = /^data: (.+)$/m.exec(block)?.[1];
        if (!type || !dataLine) return;
        const data = JSON.parse(dataLine);
        if (type === 'session') {
          state.active = { ...data, messages: [] };
          localStorage.setItem('codex-webui-antigravity-session', data.id);
          updateHeader();
          onWorkspaceChange?.(state.active?.cwd || null);
        } else if (type === 'delta') {
          clearThinking(turnId);
          text += data.text;
          const textId = data.stepId || 'text-default';
          const stepText = (liveTextByStep.get(textId) || '') + data.text;
          liveTextByStep.set(textId, stepText);
          agentItem(turnId, `${turnId}:${textId}`, stepText, 'commentary', 'inProgress');
        } else if (type === 'activity') {
          codexItem({ id: `${turnId}:thinking`, type: 'reasoning', status: 'inProgress', summary: data.text }, turnId);
        } else if (type === 'thinking') {
          codexItem({ id: `${turnId}:thinking`, type: 'reasoning', status: 'inProgress', summary: data.state === 'ACTIVE' ? 'Thinking…' : 'Working…' }, turnId);
        } else if (type === 'step') {
          clearThinking(turnId);
          codexItem(toolItem(data, turnId), turnId);
        } else if (type === 'done') {
          clearThinking(turnId);
          completed = true;
          if (data.response) text = data.response;
          if (Array.isArray(data.items)) {
            for (const item of data.items) {
              if (item.kind === 'tool') codexItem(toolItem(item, turnId), turnId);
              else if (item.kind === 'text') agentItem(turnId, `${turnId}:${item.id}`, item.text || '', item.phase || 'final');
            }
          } else if (text) agentItem(turnId, `${turnId}:assistant`, text);
          if (data.error) agentItem(turnId, `${turnId}:error`, data.error, 'final', 'failed');
        } else if (type === 'error') {
          clearThinking(turnId);
          streamError = data.error || 'Antigravity request failed';
          completed = true;
          agentItem(turnId, `${turnId}:error`, streamError, 'final', 'failed');
        }
      };
      for (;;) {
        const { value, done } = await reader.read();
        buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
        buffer = buffer.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        for (let index; (index = buffer.indexOf('\n\n')) >= 0;) {
          consume(buffer.slice(0, index));
          buffer = buffer.slice(index + 2);
        }
        if (done) break;
      }
      if (buffer.trim()) consume(buffer.trim());
      if (streamError) throw new Error(streamError);
      if (!completed) throw new Error('Antigravity stream ended before a result was received');
    } catch (error) {
      clearThinking(turnId);
      agentItem(turnId, `${turnId}:error`, error.message, 'final', 'failed');
    } finally {
      state.busy = false;
      syncButton();
      state.currentTurnId = null;
      await refreshSessions();
      if (state.active?.id) await openSession(state.active.id);
      void refreshUsage();
      if (state.queue.length) {
        const next = state.queue.shift();
        $('#prompt').value = next.prompt;
        restoreAttachments?.(next.images);
        queueMicrotask(() => void submit());
      }
    }
  }
  $('#threadSearch').addEventListener('input', () => { if (isActive()) renderList(); });
  $('#prompt').addEventListener('input', () => { if (isActive()) syncButton(); });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && isActive()) void refreshUsage(); });
  setInterval(() => { if (isActive()) void refreshUsage(); }, 60_000);
  async function getModelOptions() {
    if (!state.models.length) await refreshModels();
    return state.models.map(model => ({ id: model.id, label: model.label, family: modelFamily(model), effort: modelEffort(model) }));
  }
  function setDefaultSelection(family, effort) {
    localStorage.setItem('codex-webui-default-model-antigravity', family);
    localStorage.setItem('codex-webui-default-effort-antigravity', effort);
    if (!state.active) applyDefaultSelection();
  }
  const activeCwd = () => state.active?.cwd || '';
  return { isActive, activeCwd, setProvider, startNew, submit, renderList, syncButton, updateHeader, getModelOptions, setDefaultSelection, setFullAccessVisible };
}
