import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { basename, dirname, resolve, sep } from 'node:path';
import { resolveLocalImage } from './image-service.js';

const inside = (path, root) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
const messageText = value => typeof value === 'string' ? value.slice(0, 100_000) : '';
const toolOutputText = value => typeof value === 'string' ? value.slice(0, 24_000) : '';

const MODELS_FRESH_MS = 5 * 60_000;
const USAGE_FRESH_MS = 20_000;
const WORKER_IDLE_MS = 15 * 60_000;
const MAX_IDLE_WORKERS = 3;
const MAX_LINE_BUFFER_CHARS = 32_000_000;
const STANDBY_KEY = '__standby__';

export function parseAntigravityModels(output) {
  return String(output).split(/\r?\n/).flatMap(line => {
    const match = /^([a-z0-9][a-z0-9.-]*)\t(.+)$/.exec(line.trim());
    return match ? [{ id: match[1], label: match[2].trim() }] : [];
  });
}

export function parseAntigravityUsage(output) {
  const payload = JSON.parse(output);
  if (payload.status !== 'SUCCESS') throw new Error(payload.error || 'Antigravity usage is unavailable');
  return (payload.command?.data?.groups || []).map(group => ({
    name: String(group.name || ''),
    buckets: (group.buckets || []).map(bucket => ({
      name: String(bucket.name || ''),
      window: String(bucket.window || ''),
      remaining: Number.isFinite(bucket.remaining_fraction) ? Math.max(0, Math.min(1, bucket.remaining_fraction)) : null,
      resetTime: typeof bucket.reset_time === 'string' ? bucket.reset_time : null,
    })),
  }));
}

function appendPermissionArgs(args, permissionMode) {
  if (!['restricted', 'full'].includes(permissionMode)) throw new Error('Invalid Antigravity permission mode');
  if (permissionMode === 'full') {
    args.push('--dangerously-skip-permissions', '--settings', '{"enableTerminalSandbox":false}');
  } else {
    args.push('--mode', 'accept-edits', '--sandbox');
  }
}

export function antigravityTurnArgs({ prompt, model, conversationId, permissionMode = 'restricted' }) {
  const args = ['-p', prompt, '--output-format', 'stream-json', '--model', model];
  appendPermissionArgs(args, permissionMode);
  if (conversationId) args.push('--conversation', conversationId);
  return args;
}

export function antigravityStreamArgs({ model, conversationId, permissionMode = 'restricted' }) {
  const args = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--model', model];
  appendPermissionArgs(args, permissionMode);
  if (conversationId) args.push('--conversation', conversationId);
  return args;
}

export function summarizeAntigravityToolStep(step = {}, previous = null) {
  const state = step.state === 'DONE' ? 'DONE' : step.state === 'CANCELED' ? 'CANCELED' : 'ACTIVE';
  const active = state === 'ACTIVE';
  const info = step.tool_info || {};
  const params = (info.parameters && typeof info.parameters === 'object') ? info.parameters : {};
  const toolName = String(step.tool_name || info.name || previous?.toolName || (step.subagent_info ? 'invoke_subagent' : 'tool'));
  const errorObj = info.error;
  const error = typeof errorObj === 'string'
    ? errorObj.slice(0, 4000)
    : typeof errorObj?.message === 'string'
      ? errorObj.message.slice(0, 4000)
      : previous?.error || '';
  let output = toolOutputText(info.output) || previous?.output || '';
  const durationSeconds = Number.isFinite(step.duration_seconds) ? step.duration_seconds : (previous?.durationSeconds ?? null);

  let category = previous?.category || 'tool';
  let label = previous?.label || '';
  let detail = previous?.detail || '';
  let command = previous?.command || '';

  if (toolName === 'run_command' || toolName === 'send_command_input' || toolName === 'manage_task') {
    category = 'command';
    command = String(params.CommandLine || params.command || params.Input || command || '').trim();
    const summary = String(params.toolSummary || '').trim();
    if (toolName === 'manage_task' && !command) {
      command = `${params.Action || 'task'} ${params.TaskId || ''}`.trim();
    }
    if (active) {
      label = summary || 'Running command';
    } else if (state === 'CANCELED') {
      label = summary || 'Stopped command';
    } else {
      label = summary || 'Ran command';
    }
  } else if (['read_file', 'view_file', 'view_file_outline', 'view_code_item'].includes(toolName)) {
    category = 'read';
    const path = String(params.Path || params.AbsolutePath || params.File || '').trim();
    const range = (Number.isFinite(params.StartLine) || Number.isFinite(params.EndLine))
      ? `:${params.StartLine || 1}-${params.EndLine || ''}`
      : '';
    if (path) detail = `${path}${range}`;
    label = active ? 'Reading' : 'Read';
  } else if (['edit_file', 'write_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content'].includes(toolName)) {
    category = 'edit';
    const isWrite = toolName.startsWith('write');
    const path = String(params.Path || params.TargetFile || '').trim();
    if (path) detail = path;
    label = active ? (isWrite ? 'Writing' : 'Editing') : (isWrite ? 'Wrote' : 'Edited');
  } else if (['grep_search', 'find_by_name', 'code_search'].includes(toolName)) {
    category = 'search';
    const query = String(params.Query || params.Pattern || params.SearchPath || '').trim();
    if (query) detail = query;
    label = active ? 'Searching' : 'Searched';
  } else if (toolName === 'list_dir') {
    category = 'list';
    const path = String(params.DirectoryPath || params.Path || '').trim();
    if (path) detail = path;
    label = active ? 'Listing' : 'Listed';
  } else if (toolName === 'search_web' || toolName === 'read_url_content') {
    category = 'web';
    const target = String(params.query || params.Url || params.url || '').trim();
    if (target) detail = target;
    label = toolName === 'read_url_content'
      ? (active ? 'Fetching URL' : 'Fetched URL')
      : (active ? 'Searching web' : 'Searched web');
  } else if (toolName === 'invoke_subagent' || step.subagent_info) {
    category = 'subagent';
    const subs = Array.isArray(step.subagent_info?.subagents) ? step.subagent_info.subagents : [];
    const subLabel = subs.map(item => item?.role || item?.type_name).filter(Boolean).join(', ')
      || String(params.Role || params.TypeName || '').trim();
    if (subLabel) detail = subLabel;
    label = active ? 'Running subagent' : 'Ran subagent';
  } else if (toolName === 'update_steps') {
    category = 'plan';
    const steps = Array.isArray(params.steps) ? params.steps : [];
    if (steps.length) {
      const current = steps.find(item => item?.status === 'in_progress')?.title;
      const doneCount = steps.filter(item => item?.status === 'done').length;
      label = current ? `Step: ${current}` : (doneCount === steps.length ? 'Completed steps' : 'Updated steps');
      detail = `(${doneCount}/${steps.length})`;
      output = steps.map(item => {
        const mark = item?.status === 'done' ? '✓' : item?.status === 'in_progress' ? '●' : '○';
        return `${mark} ${item?.title || ''}`;
      }).join('\n');
    } else {
      label = label || 'Updated steps';
    }
  } else {
    category = 'tool';
    const human = toolName.replaceAll('_', ' ');
    label = active ? `Running ${human}` : `Ran ${human}`;
    const target = String(params.Path || params.query || params.Action || '').trim();
    if (target) detail = target;
  }

  return {
    kind: 'tool',
    id: previous?.id || (Number.isFinite(step.step_index) ? `step-${step.step_index}` : `tool-${randomUUID().slice(0, 8)}`),
    stepIndex: Number.isFinite(step.step_index) ? step.step_index : (previous?.stepIndex ?? null),
    state,
    category,
    toolName,
    label,
    detail,
    command,
    output,
    error,
    durationSeconds,
  };
}

function run(cli, args, { cwd, timeoutMs = 20_000, maxBytes = 1_000_000 } = {}) {
  return new Promise((done, fail) => {
    const child = spawn(cli, args, { cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', settled = false;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      error ? fail(error) : done(value);
    };
    const timer = setTimeout(() => { child.kill('SIGTERM'); finish(new Error('Antigravity command timed out')); }, timeoutMs);
    timer.unref?.();
    child.stdout.on('data', chunk => {
      stdout += chunk;
      if (stdout.length > maxBytes) { child.kill('SIGTERM'); finish(new Error('Antigravity output is too large')); }
    });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
    child.on('error', error => finish(error));
    child.on('close', code => finish(code === 0 ? null : new Error(stderr.trim() || `Antigravity exited with code ${code}`), stdout));
  });
}

function createLineReader(stream, onLine) {
  let buffer = '';
  let discardingOversized = false;
  stream.setEncoding('utf8');
  stream.on('data', chunk => {
    if (discardingOversized) {
      const newline = chunk.indexOf('\n');
      if (newline < 0) return;
      discardingOversized = false;
      buffer = chunk.slice(newline + 1);
    } else {
      buffer += chunk;
    }
    for (let index; (index = buffer.indexOf('\n')) >= 0;) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.trim()) onLine(line);
    }
    if (buffer.length > MAX_LINE_BUFFER_CHARS) {
      buffer = '';
      discardingOversized = true;
    }
  });
  return {
    flush() {
      if (!discardingOversized && buffer.trim()) onLine(buffer);
      buffer = '';
      discardingOversized = false;
    },
  };
}

function diffUsage(current, previous) {
  if (!current || typeof current !== 'object') return null;
  if (!previous || typeof previous !== 'object') return { ...current };
  const out = {};
  for (const key of Object.keys(current)) {
    const cur = current[key], prev = previous[key];
    out[key] = (Number.isFinite(cur) && Number.isFinite(prev) && cur >= prev) ? cur - prev : cur;
  }
  return out;
}

export class AntigravityService {
  constructor({ cli, storePath, defaultCwd, allowedRoots, persistentWorkers = true }) {
    this.cli = cli;
    this.storePath = storePath;
    this.defaultCwd = defaultCwd;
    this.allowedRoots = allowedRoots.map(path => realpathSync(path));
    this.persistentWorkers = persistentWorkers;
    this.sessions = new Map();
    this.activeTurns = new Map();
    this.workers = new Map();
    this.modelsCache = null;
    this.modelsInFlight = null;
    this.usageCache = null;
    this.usageInFlight = null;
    this.saveQueue = Promise.resolve();
    try {
      const saved = JSON.parse(readFileSync(storePath, 'utf8'));
      for (const session of Array.isArray(saved.sessions) ? saved.sessions : []) {
        if (typeof session.id === 'string' && Array.isArray(session.messages)) this.sessions.set(session.id, session);
      }
    } catch (error) {
      if (existsSync(storePath)) console.warn('[antigravity] could not load WebUI history:', error.message);
    }
  }

  available() { return this.cli.includes('/') ? existsSync(this.cli) : true; }

  safeCwd(input) {
    const cwd = realpathSync(resolve(input || this.defaultCwd));
    if (!this.allowedRoots.some(root => inside(cwd, root))) throw new Error('Project folder is outside allowed roots');
    return cwd;
  }

  async refreshModels() {
    if (this.modelsInFlight) return this.modelsInFlight;
    this.modelsInFlight = (async () => {
      const items = parseAntigravityModels(await run(this.cli, ['models'], { cwd: this.defaultCwd }));
      if (!items.length) throw new Error('Antigravity returned no models. Sign in with agy first.');
      this.modelsCache = { at: Date.now(), items };
      return items;
    })().finally(() => { this.modelsInFlight = null; });
    return this.modelsInFlight;
  }

  async models() {
    if (this.modelsCache) {
      if (Date.now() - this.modelsCache.at > MODELS_FRESH_MS) void this.refreshModels().catch(() => {});
      return this.modelsCache.items;
    }
    return this.refreshModels();
  }

  async usage({ refresh = false } = {}) {
    if (!refresh && this.usageCache && Date.now() - this.usageCache.at < USAGE_FRESH_MS) {
      return this.usageCache.items;
    }
    if (this.usageInFlight) return this.usageInFlight;
    this.usageInFlight = (async () => {
      const items = parseAntigravityUsage(await run(this.cli, ['usage', '--json'], { cwd: this.defaultCwd }));
      this.usageCache = { at: Date.now(), items };
      return items;
    })().finally(() => { this.usageInFlight = null; });
    return this.usageInFlight;
  }

  list() {
    return [...this.sessions.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map(({ messages, ...summary }) => ({ ...summary, busy: this.activeTurns.has(summary.id) }));
  }

  get(id) {
    const session = this.sessions.get(id);
    if (!session) return null;
    const active = this.activeTurns.get(id);
    if (!active) return session;
    if (session.messages.some(message => message.partial && message.at === active.startedAt)) return session;
    return {
      ...session,
      activeTurn: {
        startedAt: active.startedAt,
        text: active.answer,
        items: active.items.map(item => ({ ...item })),
      },
    };
  }

  async save() {
    this.saveQueue = this.saveQueue.catch(() => {}).then(async () => {
      await mkdir(dirname(this.storePath), { recursive: true, mode: 0o700 });
      const temporary = `${this.storePath}.${randomUUID()}.tmp`;
      await writeFile(temporary, JSON.stringify({ version: 1, sessions: [...this.sessions.values()] }), { mode: 0o600 });
      await rename(temporary, this.storePath);
    });
    return this.saveQueue;
  }

  disposeWorker(key, forceKill = false) {
    const worker = this.workers.get(key);
    if (!worker) return;
    this.workers.delete(key);
    clearTimeout(worker.idleTimer);
    worker.disposed = true;
    try { worker.child.stdin?.end(); } catch {}
    if (forceKill) {
      try { worker.child.kill('SIGTERM'); } catch {}
    } else {
      const killTimer = setTimeout(() => {
        if (!worker.closed) { try { worker.child.kill('SIGTERM'); } catch {} }
      }, 1500);
      killTimer.unref?.();
    }
  }

  scheduleWorkerIdle(key, worker) {
    clearTimeout(worker.idleTimer);
    worker.lastUsedAt = Date.now();
    worker.idleTimer = setTimeout(() => {
      if (this.workers.get(key) === worker && !worker.turnHandler) this.disposeWorker(key);
    }, WORKER_IDLE_MS);
    worker.idleTimer.unref?.();

    const idleEntries = [...this.workers.entries()].filter(([, item]) => !item.turnHandler);
    if (idleEntries.length > MAX_IDLE_WORKERS) {
      idleEntries.sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
      while (idleEntries.length > MAX_IDLE_WORKERS) {
        const [oldestKey] = idleEntries.shift();
        this.disposeWorker(oldestKey);
      }
    }
  }

  spawnStreamWorker(key, { cwd, model, permissionMode, conversationId }) {
    const args = antigravityStreamArgs({ model, conversationId, permissionMode });
    const child = spawn(this.cli, args, { cwd, env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    const worker = {
      key,
      child,
      cwd,
      model,
      permissionMode,
      conversationId: conversationId || null,
      stderr: '',
      closed: false,
      disposed: false,
      cumulativeUsage: null,
      turnHandler: null,
      idleTimer: null,
      lastUsedAt: Date.now(),
    };
    const reader = createLineReader(child.stdout, line => {
      let event;
      try { event = JSON.parse(line); } catch { return; }
      if (typeof event.conversation_id === 'string' && event.conversation_id) {
        worker.conversationId = event.conversation_id;
      }
      if (typeof event.result?.conversation_id === 'string' && event.result.conversation_id) {
        worker.conversationId = event.result.conversation_id;
      }
      worker.turnHandler?.onEvent(event);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { worker.stderr = (worker.stderr + chunk).slice(-4000); });
    const onExit = payload => {
      if (worker.closed) return;
      worker.closed = true;
      reader.flush();
      clearTimeout(worker.idleTimer);
      if (this.workers.get(worker.key) === worker) this.workers.delete(worker.key);
      const handler = worker.turnHandler;
      worker.turnHandler = null;
      if (handler) handler.onExit(payload);
    };
    child.on('error', error => onExit({ error }));
    child.on('close', (code, signal) => onExit({ code, signal }));
    child.unref?.();
    this.workers.set(key, worker);
    this.scheduleWorkerIdle(key, worker);
    return worker;
  }

  acquireStreamWorker(session, { cwd, model, permissionMode }) {
    const existing = this.workers.get(session.id);
    if (existing && !existing.closed && !existing.turnHandler) {
      const compatible = existing.cwd === cwd
        && existing.model === model
        && existing.permissionMode === permissionMode
        && (!session.conversationId || !existing.conversationId || existing.conversationId === session.conversationId);
      if (compatible) {
        clearTimeout(existing.idleTimer);
        return existing;
      }
      this.disposeWorker(session.id);
    }

    if (!session.conversationId) {
      const standby = this.workers.get(STANDBY_KEY);
      if (standby && !standby.closed && !standby.turnHandler
        && standby.cwd === cwd && standby.model === model && standby.permissionMode === permissionMode && !standby.conversationId) {
        this.workers.delete(STANDBY_KEY);
        clearTimeout(standby.idleTimer);
        standby.key = session.id;
        this.workers.set(session.id, standby);
        return standby;
      }
    }

    return this.spawnStreamWorker(session.id, {
      cwd,
      model,
      permissionMode,
      conversationId: session.conversationId,
    });
  }

  async warm({ sessionId = null, cwd, model, permissionMode = 'restricted' } = {}) {
    if (!this.persistentWorkers || !model || !['restricted', 'full'].includes(permissionMode)) return { warmed: false };
    const models = await this.models();
    if (!models.some(item => item.id === model)) return { warmed: false };
    const session = sessionId ? this.sessions.get(sessionId) : null;
    if (session && this.activeTurns.has(session.id)) return { warmed: true };
    const targetCwd = session ? session.cwd : this.safeCwd(cwd);
    const key = session ? session.id : STANDBY_KEY;
    const conversationId = session?.conversationId || null;
    const current = this.workers.get(key);
    if (current && !current.closed
      && current.cwd === targetCwd
      && current.model === model
      && current.permissionMode === permissionMode
      && (current.conversationId || null) === conversationId) {
      this.scheduleWorkerIdle(key, current);
      return { warmed: true };
    }
    if (current && !current.turnHandler) this.disposeWorker(key);
    if (!this.workers.has(key)) {
      this.spawnStreamWorker(key, { cwd: targetCwd, model, permissionMode, conversationId });
    }
    return { warmed: true };
  }

  async remove(id) {
    if (this.activeTurns.has(id)) throw new Error('Stop the active turn before removing this chat');
    if (!this.sessions.delete(id)) throw new Error('Chat not found');
    this.disposeWorker(id, true);
    await this.save();
  }

  cancel(id) {
    const active = this.activeTurns.get(id);
    if (!active) return false;
    active.cancel();
    return true;
  }

  close() {
    for (const [id, active] of this.activeTurns.entries()) {
      active.cancel();
      this.activeTurns.delete(id);
    }
    for (const key of [...this.workers.keys()]) {
      this.disposeWorker(key, true);
    }
  }

  async runOneShotTurn(session, prompt, permissionMode, handleEvent) {
    const args = antigravityTurnArgs({
      prompt,
      model: session.model,
      conversationId: session.conversationId,
      permissionMode,
    });
    const child = spawn(this.cli, args, { cwd: session.cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    const reader = createLineReader(child.stdout, line => {
      let event;
      try { event = JSON.parse(line); } catch { return; }
      handleEvent(event);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
    const exit = await new Promise(resolveExit => {
      child.on('error', error => resolveExit({ error, stderr: () => stderr }));
      child.on('close', (code, signal) => {
        reader.flush();
        resolveExit({ code, signal, stderr: () => stderr });
      });
    });
    return { exit, child, stderr };
  }

  async turn({ sessionId, cwd, model, prompt = '', images = [], permissionMode = 'restricted' }, emit) {
    if (typeof prompt !== 'string' || prompt.length > 32_000) throw new Error('Prompt must contain 1 to 32,000 characters');
    if (!Array.isArray(images) || images.length > 16) throw new Error('Invalid image attachments');
    const trimmedPrompt = prompt.trim();
    if (!trimmedPrompt && !images.length) throw new Error('Prompt must contain 1 to 32,000 characters');
    if (!['restricted', 'full'].includes(permissionMode)) throw new Error('Invalid Antigravity permission mode');
    const models = await this.models();
    if (!models.some(item => item.id === model)) throw new Error('Select an available Antigravity model');
    let session = sessionId ? this.sessions.get(sessionId) : null;
    if (sessionId && !session) throw new Error('Chat not found');
    if (session && this.activeTurns.has(session.id)) throw new Error('This chat already has an active turn');
    const targetCwd = session ? session.cwd : this.safeCwd(cwd);
    const validImages = images.map(item => {
      if (typeof item !== 'string' || !item.trim()) throw new Error('Invalid image attachment');
      return resolveLocalImage(item, { cwd: targetCwd, allowedRoots: this.allowedRoots }).path;
    });
    if (!session) {
      const titleSource = trimmedPrompt || `Image: ${basename(validImages[0])}`;
      session = {
        id: randomUUID(),
        conversationId: null,
        title: titleSource.replace(/\s+/g, ' ').slice(0, 80),
        cwd: targetCwd,
        model,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        messages: [],
      };
      this.sessions.set(session.id, session);
    }
    session.model = model;
    session.permissionMode = permissionMode;
    session.messages.push({
      role: 'user',
      text: trimmedPrompt,
      ...(validImages.length ? { images: validImages } : {}),
      at: Date.now(),
    });
    const cliPrompt = validImages.length
      ? `${trimmedPrompt ? `${trimmedPrompt}\n\n` : 'Please inspect the attached image(s).\n\n'}${validImages.map(path => `Attached image: ${JSON.stringify(path)}`).join('\n')}`
      : trimmedPrompt;
    session.updatedAt = Date.now();
    await this.save();
    emit('session', { id: session.id, title: session.title, cwd: session.cwd, model, permissionMode });

    const startedAt = Date.now();
    const items = [];
    const stepItems = new Map();
    let answer = '';
    const assistantMessage = { role: 'assistant', text: '', items, at: startedAt, partial: true };
    let persistTimer = null;
    const persistPartial = () => {
      if (persistTimer) return;
      persistTimer = setTimeout(() => {
        persistTimer = null;
        session.updatedAt = Date.now();
        void this.save().catch(error => console.warn('[antigravity] could not save streamed turn:', error.message));
      }, 350);
      persistTimer.unref?.();
    };
    let lastTextItem = null;
    let result = null;
    let cancelled = false;
    let cancelAction = () => {};

    const activeRecord = {
      startedAt,
      items,
      get answer() { return answer; },
      cancel: () => {
        cancelled = true;
        cancelAction();
      },
    };
    this.activeTurns.set(session.id, activeRecord);
    emit('thinking', { state: 'ACTIVE' });

    const processEvent = event => {
      if (typeof event.conversation_id === 'string' && event.conversation_id && !session.conversationId) {
        session.conversationId = event.conversation_id;
      }
      if (event.event === 'step_update') {
        const step = event.step_update || {};
        if (typeof step.conversation_id === 'string' && step.conversation_id && !session.conversationId) {
          session.conversationId = step.conversation_id;
        }
        if (step.step_type === 'agent_response') {
          const delta = typeof step.text_delta === 'string' ? step.text_delta : '';
          if (!delta && step.state !== 'DONE') return;
          const stepKey = Number.isFinite(step.step_index) ? `text-${step.step_index}` : 'text-default';
          let textItem = stepItems.get(stepKey);
          if (!textItem) {
            textItem = { kind: 'text', id: stepKey, stepIndex: Number.isFinite(step.step_index) ? step.step_index : null, text: '' };
            stepItems.set(stepKey, textItem);
            items.push(textItem);
            if (answer && delta && !answer.endsWith('\n') && lastTextItem && lastTextItem !== textItem) {
              answer += '\n\n';
            }
            lastTextItem = textItem;
          }
          if (delta) {
            textItem.text = messageText(textItem.text + delta);
            answer = messageText(answer + delta);
            assistantMessage.text = answer;
            if (!session.messages.includes(assistantMessage)) session.messages.push(assistantMessage);
            persistPartial();
            emit('delta', { text: delta, stepId: textItem.id, stepIndex: textItem.stepIndex, state: step.state || 'ACTIVE' });
          }
        } else if (step.step_type === 'tool' || step.tool_name || step.tool_info || step.subagent_info) {
          const stepKey = Number.isFinite(step.step_index) ? `tool-${step.step_index}` : `tool-${items.length}`;
          const existing = stepItems.get(stepKey) || null;
          const updated = summarizeAntigravityToolStep(step, existing);
          if (existing) {
            Object.assign(existing, updated);
          } else {
            stepItems.set(stepKey, updated);
            items.push(updated);
          }
          const target = existing || updated;
          if (!session.messages.includes(assistantMessage)) session.messages.push(assistantMessage);
          persistPartial();
          emit('step', { ...target });
        } else if (step.state === 'ACTIVE' && step.step_type && step.step_type !== 'user_input' && step.step_type !== 'checkpoint') {
          emit('thinking', { state: 'ACTIVE', stepType: step.step_type });
        }
      } else if (event.event === 'result') {
        result = event.result || null;
        if (typeof result?.conversation_id === 'string' && result.conversation_id) {
          session.conversationId = result.conversation_id;
        }
      }
    };

    let exitCode = 0;
    let exitError = null;
    let stderrText = '';
    let turnUsage = null;

    try {
      const useStreamWorker = this.persistentWorkers && !cliPrompt.startsWith('/');
      if (useStreamWorker) {
        const runWithWorker = async () => {
          const worker = this.acquireStreamWorker(session, { cwd: session.cwd, model, permissionMode });
          worker.stderr = '';
          const prevCumulative = worker.cumulativeUsage;
          return new Promise(resolveTurn => {
            let finished = false;
            const finish = outcome => {
              if (finished) return;
              finished = true;
              worker.turnHandler = null;
              resolveTurn({ worker, prevCumulative, ...outcome });
            };
            cancelAction = () => {
              this.disposeWorker(session.id, true);
              finish({ cancelled: true, code: null });
            };
            worker.turnHandler = {
              onEvent: event => {
                processEvent(event);
                if (event.event === 'result') {
                  if (worker.conversationId && !session.conversationId) session.conversationId = worker.conversationId;
                  if (result?.usage) worker.cumulativeUsage = result.usage;
                  this.scheduleWorkerIdle(session.id, worker);
                  finish({ code: 0 });
                }
              },
              onExit: ({ code, error }) => {
                finish({ code, error, exited: true });
              },
            };
            try {
              const line = JSON.stringify({ event: 'user', message: { content: cliPrompt } }) + '\n';
              worker.child.stdin.write(line);
            } catch (writeError) {
              this.disposeWorker(session.id, true);
              finish({ error: writeError, exited: true });
            }
          });
        };

        let outcome = await runWithWorker();
        if (!result && !cancelled && outcome.exited && session.conversationId && /not found/i.test(outcome.worker.stderr)) {
          session.conversationId = null;
          outcome = await runWithWorker();
        }
        exitCode = outcome.code ?? 0;
        exitError = outcome.error || null;
        stderrText = outcome.worker.stderr;
        turnUsage = diffUsage(result?.usage, outcome.prevCumulative);
      } else {
        const args = antigravityTurnArgs({ prompt: cliPrompt, model, conversationId: session.conversationId, permissionMode });
        const child = spawn(this.cli, args, { cwd: session.cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
        cancelAction = () => { try { child.kill('SIGTERM'); } catch {} };
        const reader = createLineReader(child.stdout, line => {
          let event;
          try { event = JSON.parse(line); } catch { return; }
          processEvent(event);
        });
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', chunk => { stderrText = (stderrText + chunk).slice(-4000); });
        const exit = await new Promise(resolveExit => {
          child.on('error', error => resolveExit({ error }));
          child.on('close', (code, signal) => {
            reader.flush();
            resolveExit({ code, signal });
          });
        });
        exitCode = exit.code ?? 0;
        exitError = exit.error || null;
        turnUsage = result?.usage || null;
      }
    } finally {
      this.activeTurns.delete(session.id);
      if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
    }

    const durationMs = Math.max(0, Date.now() - startedAt);
    for (const item of items) {
      if (item.kind === 'tool' && item.state === 'ACTIVE') {
        item.state = cancelled ? 'CANCELED' : 'DONE';
      }
    }

    const finalResultText = messageText(result?.response || '');
    const textItems = items.filter(item => item.kind === 'text' && item.text.trim());
    if (!textItems.length && finalResultText) {
      const synthetic = { kind: 'text', id: 'text-final', stepIndex: null, text: finalResultText };
      items.push(synthetic);
      textItems.push(synthetic);
    }
    for (let i = 0; i < items.length; i++) {
      if (items[i].kind !== 'text') continue;
      const hasLaterTool = items.slice(i + 1).some(next => next.kind === 'tool');
      items[i].phase = hasLaterTool ? 'commentary' : 'final';
    }

    const response = messageText(finalResultText || answer);
    const error = cancelled
      ? null
      : exitError?.message
        || result?.error
        || (result ? (result.status !== 'SUCCESS' ? (stderrText.trim() || `Antigravity ended with status ${result.status}`) : null)
          : (stderrText.trim() || `Antigravity exited with code ${exitCode}`));

    if (response || items.some(item => item.kind === 'tool')) {
      Object.assign(assistantMessage, {
        text: response,
        items,
        durationMs,
        cancelled: cancelled || undefined,
        partial: false,
        at: Date.now(),
        usage: turnUsage,
      });
      if (!session.messages.includes(assistantMessage)) session.messages.push(assistantMessage);
    } else if (session.messages.includes(assistantMessage)) {
      session.messages.splice(session.messages.indexOf(assistantMessage), 1);
    }
    if (error) {
      session.messages.push({ role: 'error', text: String(error).slice(0, 4000), at: Date.now() });
    }
    session.updatedAt = Date.now();
    await this.save();
    emit('done', { sessionId: session.id, response, items, durationMs, cancelled, error, usage: turnUsage });
  }
}
