// warp-kit - OpenCode plugin.
//
// Local, editable prompt packs ("jailbreaks") injected into the system prompt
// of every session. Everything stays on disk; there are no network calls and
// no license, key, token, or account checks.
//
// One default export serves both plugin APIs: V2 reads `id` + `setup`, V1
// calls `server()`.

import {
  stateDir,
  readState,
  getPack,
  addPack,
  updatePack,
  removePack,
  setActive,
  setAutoApply,
  setAutoReset,
  updateState,
  setRestartInitiated,
  clearRestartInitiated,
  restartInitiated,
} from './lib/store.mjs';
import { SEED_PACKS, renderPacks } from './lib/packs.mjs';
import {
  warpStatus,
  warpDry,
  warpApply,
  warpRestore,
  spawnAutoReset,
  rotateInPlace,
} from './lib/warp.mjs';
import {
  FlipTracker,
  SingleFlight,
  MAX_FLIPS,
  MAX_RESUME_ATTEMPTS,
  RESUME_TEXT,
  classifyForResume,
  sessionOutcome,
  snapshotEntriesFromSessions,
  mergeSnapshot,
  loadSnapshot,
  updateSnapshot,
  lastUserTask,
  nativeResumeReason,
  resumeTextWithContext,
} from './lib/rescue.mjs';
import { createGuardian } from './lib/warp-linux-guardian.mjs';
import {
  classifyProviderError,
  resolveAuthorizedFallback,
} from './lib/provider-policy.mjs';
import {
  recordProviderFailure,
  listProviderCooldowns,
  formatDuration,
} from './lib/provider-health.mjs';
import rpcContract from './rpc.cjs';
import { appendLogLine, privateLogPath } from './lib/warp-linux-common.mjs';

const { WarpControl } = rpcContract;

// Diagnostics: one line per decision in the user-private state log
// (~/.local/state/opencode/warpkit-logs/auto.log, mode 0600 inside 0700 dir).
// Never use a predictable shared /tmp path.
function autoLog(line) {
  try {
    appendLogLine(privateLogPath(process.env, 'auto.log'), new Date().toISOString() + ' ' + line);
  } catch (_) {}
}

const errMsg = (e) => (e && e.message ? e.message : String(e));
const PROCESS_STARTED_AT = Date.now() - Math.round(process.uptime() * 1000);
const WARP_MODES = ['Full', 'KeysOnly', 'IdentityOnly'];

// Process-wide rescue state. setup() runs once per location but the server
// process is shared, so rotation coalescing / flip caps must live on
// globalThis or parent+children in different locations would overlap operations.
const G = (globalThis.__warpkitRescue ||= {
  flips: new FlipTracker(),
  flight: new SingleFlight(),
  lastRotateOkAt: 0,
  lastRotateAttemptAt: 0,
  lastRotateFailAt: 0,
  resumedAt: new Map(),
  resumePassStarted: false,
  keysLogged: false,
  guardian: null,
  guardianRefs: 0,
});

// `prompt.text` is the raw text after the slash command. Some clients echo the
// command name back, so drop it when it is one of ours (but leave pack ids that
// happen to start with "warpkit-" alone).
function rawArgs(prompt) {
  let text = String((prompt && prompt.text) || '').replace(/\r\n?/g, '\n');
  const m = text.match(/^\s*\/?([a-z0-9-]+)\b/i);
  if (m && Object.prototype.hasOwnProperty.call(handlers, m[1])) {
    text = text.slice(m[0].length);
  }
  return text;
}

// First line = command arguments, remaining lines = multi-line body.
function splitFirstLine(text) {
  const lines = String(text || '').split('\n');
  const first = (lines.shift() || '').trim();
  const body = lines.join('\n').replace(/^\n+/, '').replace(/\s+$/, '');
  return { first, body };
}

function activePacks(state) {
  const packs = Array.isArray(state.packs) ? state.packs : [];
  return (Array.isArray(state.active) ? state.active : [])
    .map((id) => packs.find((p) => p && p.id === id))
    .filter(Boolean);
}

function cmdList() {
  const state = readState();
  const packs = Array.isArray(state.packs) ? state.packs : [];
  if (!packs.length) return 'No packs. Create one with warpkit-add.';
  const active = new Set(state.active || []);
  const lines = packs.map((p) => {
    const tags = p.tags && p.tags.length ? ` [${p.tags.join(', ')}]` : '';
    const mark = active.has(p.id) ? '  (active)' : '';
    return `- ${p.id} - ${p.title}${tags}${mark}`;
  });
  return ['Packs:', ...lines].join('\n');
}

function cmdShow(prompt) {
  const args = rawArgs(prompt).trim();
  if (!args) return 'Usage: warpkit-show <id>';
  const id = args.split(/\s+/)[0];
  const pack = getPack(id);
  if (!pack) return `No pack with id "${id}".`;
  return `${pack.title} (${pack.id})\n\n${pack.body}`;
}

function cmdAdd(prompt) {
  const { first, body } = splitFirstLine(rawArgs(prompt));
  const [id, ...titleParts] = first.split(/\s+/).filter(Boolean);
  if (!id) return 'Usage: warpkit-add <id> <title>\nPut the pack body on the following lines.';
  if (!body) return 'Error: pack body is empty. Put the body on the lines after the command.';
  const title = titleParts.join(' ') || id;
  const pack = addPack({ id, title, body });
  return `Added pack "${pack.id}" (${pack.title}).`;
}

function cmdEdit(prompt) {
  const { first, body } = splitFirstLine(rawArgs(prompt));
  const id = first.split(/\s+/)[0];
  if (!id) return 'Usage: warpkit-edit <id>\nPut the new body on the following lines.';
  if (!body) return 'Error: pack body is empty. Put the new body on the lines after the command.';
  const pack = updatePack(id, { body });
  return `Updated pack "${pack.id}".`;
}

function cmdRemove(prompt) {
  const id = rawArgs(prompt).trim().split(/\s+/)[0];
  if (!id) return 'Usage: warpkit-remove <id>';
  return removePack(id) ? `Removed pack "${id}".` : `No pack with id "${id}".`;
}

function cmdUse(prompt) {
  const args = rawArgs(prompt).trim();
  const ids = !args || /^none$/i.test(args)
    ? []
    : args.split(',').map((s) => s.trim()).filter(Boolean);
  const active = setActive(ids);
  return active.length
    ? `Active packs: ${active.join(', ')}`
    : ids.length
      ? 'Active packs: none (no valid ids given).'
      : 'Active packs: none.';
}

function cmdAuto(prompt) {
  const arg = rawArgs(prompt).trim().toLowerCase();
  if (arg === 'on' || arg === 'off') {
    const value = setAutoApply(arg === 'on');
    return `Auto-apply is now ${value ? 'on' : 'off'}.`;
  }
  return `Usage: warpkit-auto <on|off>\nAuto-apply is currently ${readState().autoApply ? 'on' : 'off'}.`;
}

function cmdAutoReset(prompt) {
  const arg = rawArgs(prompt).trim().toLowerCase();
  const state = readState();
  let value = state.autoReset;
  if (arg === 'on') value = true;
  else if (arg === 'off') value = false;
  else if (arg === '' || arg === 'toggle') value = !value;
  else return 'Usage: warpkit-autoreset <on|off>';
  setAutoReset(value);
  if (!value) cancelGuardian('auto-reset turned off');
  return value
    ? 'Provider-cooldown recovery is now on: quota cooldowns are respected, sessions wait for the documented reset window, and WARP is never rotated to evade quotas.'
    : 'Provider-cooldown recovery is now off.';
}

function cancelGuardian(reason) {
  try {
    if (G.guardian && typeof G.guardian.cancelAll === 'function') G.guardian.cancelAll(reason);
  } catch (_) {}
}

function cmdStatus() {
  const state = readState();
  const packs = Array.isArray(state.packs) ? state.packs : [];
  const active = (state.active || []).map((id) => {
    const p = packs.find((x) => x.id === id);
    return p ? `${id} (${p.title})` : id;
  });
  const cooldowns = listProviderCooldowns(Date.now());
  return [
    `Active packs: ${active.length ? active.join(', ') : 'none'}`,
    `Auto-apply: ${state.autoApply ? 'on' : 'off'}`,
    cooldowns.length
      ? `Provider cooldowns: ${cooldowns.map((c) => `${c.key} LIMITED until ${new Date(c.until).toISOString()} (${formatDuration(c.remainingMs)})`).join('; ')}`
      : 'Provider cooldowns: none',
    `State dir: ${stateDir()}`,
    'offline: no key, no network',
  ].join('\n');
}

function cmdReset() {
  return updateState((state) => {
    const packs = Array.isArray(state.packs) ? state.packs : [];
    const seedIds = new Set(SEED_PACKS.map((p) => p.id));
    const byId = new Map(packs.map((p) => [p.id, p]));
    const seeds = SEED_PACKS.map((p) => ({
      ...p,
      tags: [...(p.tags || [])],
      source: 'seed',
      createdAt: (byId.get(p.id) && byId.get(p.id).createdAt) || new Date().toISOString(),
    }));
    // Keep local (user) packs untouched; replace only the seed ids.
    const local = packs.filter((p) => p.source !== 'seed' && !seedIds.has(p.id));
    state.packs = [...seeds, ...local];
    return `Restored ${seeds.length} seed packs. Local packs kept: ${local.length}.`;
  });
}

function warpMode(text) {
  const first = String(text || '').trim().split(/\s+/)[0].toLowerCase();
  return WARP_MODES.find((m) => m.toLowerCase() === first) || 'Full';
}

function cmdWarpStatus() {
  return warpStatus().text;
}

function cmdWarpDry(prompt) {
  return warpDry({ mode: warpMode(rawArgs(prompt)) }).text;
}

function cmdWarpApply(prompt) {
  return warpApply({ mode: warpMode(rawArgs(prompt)) }).text;
}

function cmdWarpKeys() {
  return warpApply({ mode: 'KeysOnly' }).text;
}

function cmdWarpIdentity() {
  return warpApply({ mode: 'Full' }).text;
}

function cmdWarpRestore(prompt) {
  const id = rawArgs(prompt).trim().split(/\s+/)[0];
  if (!id) return 'Usage: warpkit-warp-restore <id|last>';
  return warpRestore({ restoreId: id }).text;
}

function cmdWarpRestart(prompt) {
  // Explicit full route-maintenance restart. The detached launcher refreshes
  // the WARP route, then closes only the OpenCode PID supplied by the caller
  // and reopens it. It never probes provider quotas.
  const mode = warpMode(rawArgs(prompt));
  cancelGuardian('explicit route-maintenance restart requested');
  const r = spawnAutoReset(mode);
  if (!r || !r.ok) {
    return `${r && r.text ? r.text : 'warpkit: could not start route-maintenance restart.'}`;
  }
  try { setRestartInitiated(Date.now()); } catch (_) {}
  return `Explicit WARP route maintenance (${mode}) started; this OpenCode process will be closed and reopened.`;
}

async function cmdWarpMaintain() {
  // Explicit in-place route maintenance: OpenCode stays open. Never called
  // from provider quota handling and never probes provider usage.
  cancelGuardian('explicit in-place route maintenance requested');
  const r = await rotateInPlace('KeysOnly');
  if (r && r.text) return r.text;
  return r && r.ok
    ? 'warpkit: route maintenance complete.'
    : 'warpkit: route maintenance failed.';
}

const handlers = {
  'warpkit-list': cmdList,
  'warpkit-show': cmdShow,
  'warpkit-add': cmdAdd,
  'warpkit-edit': cmdEdit,
  'warpkit-remove': cmdRemove,
  'warpkit-use': cmdUse,
  'warpkit-auto': cmdAuto,
  'warpkit-autoreset': cmdAutoReset,
  'warpkit-status': cmdStatus,
  'warpkit-reset': cmdReset,
  'warpkit-warp-status': cmdWarpStatus,
  'warpkit-warp-dry': cmdWarpDry,
  'warpkit-warp-apply': cmdWarpApply,
  'warpkit-warp-keys': cmdWarpKeys,
  'warpkit-warp-identity': cmdWarpIdentity,
  'warpkit-warp-restore': cmdWarpRestore,
  'warpkit-warp-restart': cmdWarpRestart,
  'warpkit-warp-maintain': cmdWarpMaintain,
};

function runCommand(name, prompt) {
  const handler = handlers[name];
  if (!handler) return `Unknown warpkit command: ${name}`;
  return handler(prompt);
}

// One source of truth for V2 and V1 command descriptions. Wording separates
// explicit route maintenance from automatic provider-cooldown recovery.
const COMMAND_DESCRIPTIONS = [
  ['warpkit-list', 'List local prompt packs and mark the active ones.'],
  ['warpkit-show', 'Print one pack body. Usage: warpkit-show <id>'],
  ['warpkit-add', 'Create a pack. Usage: warpkit-add <id> <title>, body on following lines.'],
  ['warpkit-edit', 'Replace a pack body. Usage: warpkit-edit <id>, new body on following lines.'],
  ['warpkit-remove', 'Delete a pack. Usage: warpkit-remove <id>'],
  ['warpkit-use', 'Set active packs. Usage: warpkit-use <id,id,...|none> (max 4).'],
  ['warpkit-auto', 'Toggle injection. Usage: warpkit-auto <on|off>'],
  ['warpkit-autoreset', 'Toggle automatic provider-cooldown recovery (waits for the documented reset; never rotates WARP for quota). Usage: warpkit-autoreset <on|off>'],
  ['warpkit-status', 'Show active packs, autoApply, state dir, and offline status.'],
  ['warpkit-reset', 'Restore the four seed packs, keeping local packs.'],
  ['warpkit-warp-status', 'Read-only WARP status (warp-cli status + registration show).'],
  ['warpkit-warp-dry', 'Dry-run explicit WARP route maintenance. Usage: warpkit-warp-dry [Full|KeysOnly|IdentityOnly].'],
  ['warpkit-warp-apply', 'Apply explicit WARP route maintenance with sudo/pkexec elevation. Usage: warpkit-warp-apply [Full|KeysOnly|IdentityOnly].'],
  ['warpkit-warp-keys', 'Apply explicit WARP route maintenance (KeysOnly) with sudo/pkexec elevation.'],
  ['warpkit-warp-identity', 'Apply explicit WARP route maintenance (Full) with sudo/pkexec elevation.'],
  ['warpkit-warp-restore', 'Restore a WARP backup with sudo/pkexec elevation. Usage: warpkit-warp-restore <id|last>.'],
  ['warpkit-warp-maintain', 'Explicit in-place WARP route maintenance: refresh keys and reconnect once; OpenCode stays open; never for provider quota.'],
  ['warpkit-warp-restart', 'Explicit WARP route maintenance that closes this OpenCode process and reopens it. Usage: warpkit-warp-restart [Full|KeysOnly|IdentityOnly].'],
];

// Both session hooks read state fresh on each event so on/off switches take
// effect without a reload.
function addPacks(event) {
  const state = readState();
  if (!state.autoApply) return;
  const text = renderPacks(activePacks(state));
  if (text && event && Array.isArray(event.system)) {
    event.system.push({ type: 'text', text });
  }
}

// Quota detection lives in lib/provider-policy.mjs and is shared by the
// retry hook, the event fallback and the CLI/guardian diagnostics. It keeps
// quota exhaustion separate from network, auth, and generic rate-limit errors.

export default {
  id: 'warp-kit',

  async setup(ctx) {
    const disposers = [];
    const track = (registration) => {
      if (registration && typeof registration.dispose === 'function') disposers.push(registration);
      return registration;
    };

    const synthetic = async (sessionID, text) => {
      if (!sessionID) return;
      try {
        await ctx.session.synthetic({ sessionID, text });
      } catch (_) {
        // Replies are best-effort; never break a session over one.
      }
    };

    // Process-wide guardian (reused if setup runs for more than one location).
    let guardian = G.guardian || null;

    // --- Subagent rescue -------------------------------------------------
    // A provider free-usage limit is a provider quota/cooldown, not a WARP
    // route failure: refresh no route, record a provider/model cooldown that
    // honors Retry-After, and keep parent + child subagents alive in the same
    // process. While hidden retries remain the retry hook delays the step; at
    // the bounded cap (or on step.failed) the guardian resumes the session
    // with context once the documented cooldown passes. `/warpkit-warp-restart`
    // and `warpkit reset` remain explicit manual WARP actions.
    // After an explicit plugin-led restart, a deferred pass re-prompts only
    // the children that OpenCode's own boot sweep did NOT already resume,
    // carrying their original task context so they continue the right work
    // instead of re-reporting stale results from earlier runs.
    if (!G.keysLogged) {
      G.keysLogged = true;
      try {
        autoLog(`ctx.session keys: ${Object.keys(ctx.session || {}).join(',')}`);
      } catch (_) {}
    }

    const listSessions = async (args) => {
      if (!ctx.session || typeof ctx.session.list !== 'function') return [];
      try {
        const res = await ctx.session.list(args);
        const items = Array.isArray(res) ? res : res && (res.data || res.sessions);
        return Array.isArray(items) ? items : [];
      } catch (_) {
        return [];
      }
    };

    const getSessionInfo = async (sessionID) => {
      try {
        if (!ctx.session || typeof ctx.session.get !== 'function') return null;
        const res = await ctx.session.get({ sessionID });
        if (!res || typeof res !== 'object') return null;
        // Builds differ on wrapping: accept either SessionInfo or { data }.
        return res.data && typeof res.data === 'object' ? res.data : res;
      } catch (_) {
        return null;
      }
    };

    const fetchContextMessages = async (sessionID) => {
      try {
        if (!ctx.session || typeof ctx.session.context !== 'function') return [];
        const res = await ctx.session.context({ sessionID });
        const msgs = Array.isArray(res) ? res : res && (res.messages || []);
        return Array.isArray(msgs) ? msgs : [];
      } catch (_) {
        return [];
      }
    };

    const snapshotFor = async (triggerSessionID) => {
      try {
        let sessions = [];
        if (triggerSessionID) {
          // Only children (depth 2) of the failing/trigger session — never
          // the whole location. The trigger itself is added below.
          const seen = new Set([String(triggerSessionID)]);
          let parents = [String(triggerSessionID)];
          for (let depth = 0; depth < 2 && parents.length; depth++) {
            const next = [];
            for (const parentID of parents) {
              const kids = await listSessions({ parentID, limit: 50 });
              sessions.push(...kids);
              for (const k of kids) {
                const kidID = String(k.id || k.sessionID || '');
                if (kidID && !seen.has(kidID)) {
                  seen.add(kidID);
                  next.push(kidID);
                }
              }
            }
            parents = next;
          }
          // Always include the trigger session itself so it can be rescued.
          const trigger = await getSessionInfo(triggerSessionID);
          if (trigger) {
            sessions.unshift(trigger);
          }
        } else {
          // Manual restart with no failing session: don't snapshot every
          // session in the location. OpenCode's own boot sweep resumes
          // suspended children; the plugin only records that a restart
          // happened so the post-restart pass is allowed to run.
          return [];
        }

        const now = Date.now();
        const entries = snapshotEntriesFromSessions(sessions, triggerSessionID, now);
        // Enrich each entry with the last user task for context-preserving resume.
        for (const entry of entries) {
          try {
            const task = await lastUserTask(await fetchContextMessages(entry.sessionID));
            if (task) entry.task = task;
          } catch (_) {}
          entry.savedAt = now;
        }
        if (entries.length) updateSnapshot((existing) => mergeSnapshot(existing, entries));
        autoLog(`snapshot: ${entries.length} session(s) recorded (trigger=${triggerSessionID || 'none'})`);
        return entries;
      } catch (e) {
        autoLog(`snapshot failed: ${errMsg(e)}`);
        return [];
      }
    };

    // A recently verified rotation only coalesces bursts of MANUAL in-place
    // reset requests from the same moment. Provider quota errors never enter
    // this path: rotating a WARP exit IP is not a quota reset.
    const QUOTA_COOLDOWN_MS = 15 * 60 * 1000;
    const quotaCooldownMs = () => {
      const raw = Number(process.env.WARPKIT_QUOTA_COOLDOWN_MS ?? process.env.WARPKIT_LIMITED_COOLDOWN_MS);
      return Number.isFinite(raw) && raw >= 0 ? raw : QUOTA_COOLDOWN_MS;
    };
    const providerMaxRetryDelayMs = () => {
      const raw = Number(process.env.WARPKIT_PROVIDER_MAX_RETRY_DELAY_MS);
      return Number.isFinite(raw) && raw >= 250 ? raw : 30 * 60 * 1000;
    };
    const providerRetryDelay = (until, now = Date.now()) => {
      const remaining = Math.max(0, Number(until) - now);
      const withBuffer = remaining > 0 ? remaining + 1000 : 1000;
      return Math.max(250, Math.min(providerMaxRetryDelayMs(), withBuffer));
    };
    const providerIdentity = (event) => {
      const error = event && event.error;
      const data = event && event.data && typeof event.data === 'object' ? event.data : {};
      const errData = error && error.data && typeof error.data === 'object' ? error.data : {};
      const modelRaw = event && (event.model || event.modelID)
        || (error && (error.model || error.modelID))
        || data.model || data.modelID || errData.model || errData.modelID || '';
      const model = String(modelRaw || 'default').trim().slice(0, 160) || 'default';
      let provider = String(
        (event && (event.providerID || event.provider))
        || (error && (error.providerID || error.provider))
        || data.providerID || data.provider || errData.providerID || errData.provider
        || '',
      ).trim();
      if (!provider && model.includes('/')) provider = model.split('/')[0];
      return { provider: provider || 'unknown', model };
    };
    const formatUntil = (ms) => new Date(Number(ms)).toISOString();

    const resumeRecently = (sessionID) => {
      const at = G.resumedAt.get(sessionID) || 0;
      return Date.now() - at < 600000;
    };

    const resumeSynthetic = async (sessionID, source, task) => {
      try {
        const text = task ? resumeTextWithContext(task) : RESUME_TEXT;
        if (ctx.session && typeof ctx.session.synthetic === 'function') {
          await ctx.session.synthetic({ sessionID, text });
        } else if (ctx.session && typeof ctx.session.prompt === 'function') {
          await ctx.session.prompt({ sessionID, text });
        } else {
          autoLog(`${source}: no synthetic/prompt API to resume ${sessionID}`);
          return false;
        }
        G.resumedAt.set(sessionID, Date.now());
        return true;
      } catch (e) {
        autoLog(`${source}: resume prompt failed for ${sessionID}: ${errMsg(e)}`);
        return false;
      }
    };

    const bumpSnapshotAttempt = (sessionID) => {
      try {
        updateSnapshot((list) => list
          .map((e) => (e.sessionID === sessionID ? { ...e, attempts: (e.attempts || 0) + 1 } : e))
          .filter((e) => e.sessionID !== sessionID || e.attempts < MAX_RESUME_ATTEMPTS));
      } catch (_) {}
    };

    const dropSnapshotEntry = (sessionID) => {
      try {
        updateSnapshot((list) => list.filter((e) => e.sessionID !== sessionID));
      } catch (_) {}
    };

    const recordQuotaCooldown = (source, event, state) => {
      const { provider, model } = providerIdentity(event);
      const health = recordProviderFailure({
        provider,
        model,
        error: event && event.error,
        quotaCooldownMs: quotaCooldownMs(),
      });
      const until = health.until != null
        ? health.until
        : Date.now() + quotaCooldownMs();
      const remaining = Math.max(0, until - Date.now());
      autoLog(
        `${source}: LIMITED until ${formatUntil(until)} (${formatDuration(remaining)}) for ${health.key}; provider quota is not a WARP failure, no route rotation`,
      );
      const fallback = resolveAuthorizedFallback(state, model === 'default' ? '' : model);
      if (fallback) {
        // Fallback is only ever advisory here: the host owns model selection.
        // Never switch models or invent credentials behind the user's back.
        autoLog(`${source}: authorized fallback ${fallback} is configured for this session (advisory only)`);
      }
      return { health, provider, model, until };
    };

    // Retry hook path: for provider quota errors respect Retry-After and wait.
    // Never rotate WARP on a quota refusal: a fresh exit IP is not a quota
    // reset. Hidden retries are per-session bounded; when the cap is reached
    // the guardian wakes the session at the cooldown reset time without
    // touching the network. Other provider errors are classified and recorded
    // only when they carry a cooldown signal.
    const handleProviderError = async (event) => {
      const error = event && event.error;
      const classification = classifyProviderError(error);
      const source = `retry:${(error && error.type) || classification.kind || ''}`;
      try {
        const state = readState();
        if (!state.autoReset) return;
        if (classification.kind !== 'quota') {
          if (
            classification.retryAfterUntil != null ||
            ['rate_limit', 'server', 'timeout'].includes(classification.kind)
          ) {
            const { provider, model } = providerIdentity(event);
            const health = recordProviderFailure({
              provider,
              model,
              error,
              quotaCooldownMs: quotaCooldownMs(),
            });
            if (health.recorded && health.until != null) {
              autoLog(
                `${source}: provider ${classification.kind}/${classification.reason} cooldown until ${formatUntil(health.until)} (${formatDuration(health.remainingMs)}) for ${health.key}; WARP not rotated`,
              );
            }
          } else {
            autoLog(`${source}: non-quota provider error (${classification.kind}); not rotating WARP`);
          }
          return;
        }
        const sessionID = event && event.sessionID;
        const { until } = recordQuotaCooldown(source, event, state);
        if (!sessionID) {
          autoLog(`${source}: no session id to wait for; cooldown recorded only`);
          return;
        }
        if (!G.flips.tryFlip(sessionID)) {
          await snapshotFor(sessionID);
          autoLog(`${source}: hidden retry cap reached for ${sessionID}; waiting for provider cooldown without rotating WARP`);
          if (guardian) guardian.requestCooldownRecovery(sessionID, { until, source });
          return;
        }
        const flipsUsed = G.flips.count(sessionID);
        const delay = providerRetryDelay(until);
        event.decision = { retry: true, delay };
        autoLog(
          `${source}: decision flipped to retry ${flipsUsed}/${MAX_FLIPS} in ${Math.round(delay / 1000)}s for ${sessionID} (provider cooldown, no WARP rotation)`,
        );
      } catch (e) {
        autoLog(`${source}: handler failed: ${errMsg(e)}`);
      }
    };

    // Shared resume pass: re-prompt the trigger session and any
    // terminally-failed children that are still idle/failed. Context is
    // carried from the snapshot; each entry is attempt-capped.
    const resumeFromEntries = async (sessionID, entries, source) => {
      const targets = new Map();
      targets.set(sessionID, null);
      for (const e of entries) targets.set(e.sessionID, e);
      let resumed = 0;
      for (const [sid, entry] of targets) {
        if (!sid || resumeRecently(sid)) continue;
        const info = await getSessionInfo(sid);
        // Don't re-prompt a session that is already done or busy again.
        if (sessionOutcome(info) === 'succeeded') {
          dropSnapshotEntry(sid);
          continue;
        }
        const verdict = classifyForResume(info, (entry && entry.attempts) || 0);
        if (verdict !== 'resume') {
          autoLog(`${source}: ${sid} verdict ${verdict}; skipped`);
          dropSnapshotEntry(sid);
          continue;
        }
        const task = (entry && entry.task) || null;
        if (await resumeSynthetic(sid, source, task)) {
          G.flips.reset(sid);
          bumpSnapshotAttempt(sid);
          autoLog(`${source}: resumed ${sid} in place`);
          resumed++;
        } else {
          bumpSnapshotAttempt(sid);
        }
      }
      return resumed;
    };

    const recoverSession = async (sessionID, source) => {
      if (!sessionID) return false;
      return G.flight.run(`recover:${sessionID}`, async () => {
        try {
          if (!readState().autoReset) return false;
          const info = await getSessionInfo(sessionID);
          if (sessionOutcome(info) === 'succeeded') {
            dropSnapshotEntry(sessionID);
            return false;
          }
          const entries = await snapshotFor(sessionID);
          return (await resumeFromEntries(sessionID, entries, source)) > 0;
        } catch (e) {
          autoLog(`${source}: recovery resume failed for ${sessionID}: ${errMsg(e)}`);
          return false;
        }
      });
    };

    // step.failed path: the session settled terminally (retry hook exhausted
    // or bypassed). For a provider quota failure, snapshot the session and
    // schedule a resume at the documented cooldown reset time — never rotate
    // WARP to evade a provider quota.
    const rescueFailed = async (sessionID, source, error) => {
      if (!sessionID) return;
      return G.flight.run(`rescue:${sessionID}`, async () => {
        try {
          const state = readState();
          if (!state.autoReset) return;
          const classification = classifyProviderError(error);
          if (classification.kind !== 'quota') {
            autoLog(`${source}: non-quota provider error (${classification.kind}); not scheduling quota recovery`);
            return;
          }
          const { until } = recordQuotaCooldown(source, { sessionID, error }, state);
          await snapshotFor(sessionID);
          if (guardian) guardian.requestCooldownRecovery(sessionID, { until, source });
          autoLog(`${source}: scheduled resume for ${sessionID} at ${formatUntil(until)} (no WARP rotation)`);
        } catch (e) {
          autoLog(`${source}: rescue failed: ${errMsg(e)}`);
        }
      });
    };

    // Start the background guardian once per server process. The health
    // timer checks WARP/proxy (and repairs this process's proxy env); the
    // cooldown timer resumes provider-limited sessions when Retry-After/reset
    // passes without rotating WARP. It has no route-rotation path. Dispose is
    // ref-counted so unloading one location doesn't stop the guardian for
    // another.
    if (!guardian) {
      guardian = createGuardian({
        enabled: () => readState().autoReset,
        onRecovered: async ({ sessionIDs, source }) => {
          for (const sid of sessionIDs) await recoverSession(sid, source);
        },
        log: autoLog,
      });
      G.guardian = guardian;
      G.guardianRefs = 1;
      guardian.start();
    } else {
      G.guardianRefs = (G.guardianRefs || 1) + 1;
    }
    track({
      dispose: () => {
        const owner = guardian;
        G.guardianRefs = Math.max(0, (G.guardianRefs || 1) - 1);
        if (G.guardianRefs === 0 && G.guardian) {
          try { G.guardian.stop(); } catch (e) { autoLog(`guardian stop failed: ${errMsg(e)}`); }
          if (G.guardian === owner) G.guardian = null;
        }
      },
    });

    // After a plugin-led restart (setup runs again in the new process),
    // re-prompt only children that OpenCode's own boot sweep did NOT already
    // resume. Busy = core resumed it; restart synthetic in transcript = core
    // re-injected it; succeeded = done. Each entry is consumed once
    // (attempt-capped).
    const scheduleRestartResume = () => {
      const restartAt = restartInitiated();
      if (!restartAt || G.resumePassStarted) {
        return;
      }
      G.resumePassStarted = true;
      void (async () => {
        try {
          await new Promise((r) => setTimeout(r, 20000));
          // Consume the marker only when the deferred pass actually runs: if
          // this process dies during the delay, the next boot still sees it.
          clearRestartInitiated();
          const entries = loadSnapshot();
          if (!entries.length) return;
          autoLog(`restart-resume: checking ${entries.length} snapshot entr${entries.length === 1 ? 'y' : 'ies'}`);
          const keep = [];
          for (const entry of entries) {
            if (!entry.sessionID || resumeRecently(entry.sessionID)) continue;
            const info = await getSessionInfo(entry.sessionID);
            const contextMsgs = await fetchContextMessages(entry.sessionID);
            // Only activity / restart synthetics after this process booted
            // (and after the restart was initiated) count: stale busy times
            // from before the restart, our own earlier re-prompts, and notices
            // from a previous boot must not make a dead child look resumed.
            const sinceRestart = Math.max(restartAt, PROCESS_STARTED_AT);
            const reason = nativeResumeReason(info, contextMsgs, sinceRestart);
            if (reason) {
              autoLog(`restart-resume: ${entry.sessionID} ${reason}; dropping`);
              continue;
            }
            const verdict = classifyForResume(info, entry.attempts || 0);
            if (verdict !== 'resume') {
              autoLog(`restart-resume: ${entry.sessionID} verdict ${verdict}; dropping`);
              continue;
            }
            const task = entry.task || null;
            if (await resumeSynthetic(entry.sessionID, 'restart-resume', task)) {
              G.flips.reset(entry.sessionID);
              const attempts = (entry.attempts || 0) + 1;
              if (attempts < MAX_RESUME_ATTEMPTS) {
                keep.push({ ...entry, attempts });
              }
              autoLog(`restart-resume: re-prompted ${entry.sessionID} (attempt ${attempts})`);
            } else {
              // Failed delivery still counts toward the cap so a dead session
              // isn't re-tried at the same count on every restart.
              const attempts = (entry.attempts || 0) + 1;
              if (attempts < MAX_RESUME_ATTEMPTS) {
                keep.push({ ...entry, attempts });
              }
            }
          }
          // Only update/remove the entries this pass inspected; sessions
          // snapshotted while the deferred pass was running must survive.
          const byID = new Map(entries.map((e) => [e.sessionID, e]));
          updateSnapshot((current) => current.flatMap((entry) => {
            if (!byID.has(entry.sessionID)) return [entry];
            const kept = keep.find((k) => k.sessionID === entry.sessionID);
            return kept ? [kept] : [];
          }));
        } catch (e) {
          autoLog(`restart-resume failed: ${errMsg(e)}`);
          try { clearRestartInitiated(); } catch (_) {}
        }
      })();
    };
    scheduleRestartResume();

    const commands = COMMAND_DESCRIPTIONS;

    try {
      track(await ctx.command.transform((editor) => {
        for (const [name, description] of commands) {
          track(editor.add({
            name,
            description,
            execute: async ({ sessionID, prompt }) => {
              let text;
              try {
                text = await runCommand(name, prompt);
              } catch (e) {
                text = `warpkit: ${errMsg(e)}`;
              }
              await synthetic(sessionID, text);
            },
          }));
        }
      }));
    } catch (e) {
      autoLog(`command registration failed: ${errMsg(e)}`);
    }

    try {
      track(await ctx.tool.transform((editor) => {
        track(editor.add({
          name: 'warpkit_reset',
          namespace: 'warpkit',
          description: 'Local Cloudflare WARP route-maintenance utility (status, dry-run, apply, keys, identity, restore). Provider quotas are never evaded.',
          input: {
            type: 'object',
            properties: {
              action: {
                type: 'string',
                enum: ['status', 'dry-run', 'apply', 'keys', 'identity', 'restore'],
              },
              mode: { type: 'string', enum: WARP_MODES },
              proxy: { type: 'string' },
              restoreId: { type: 'string' },
            },
            required: ['action'],
          },
          execute: async (input, context = {}) => {
            const action = String((input && input.action) || 'status');
            if (context.signal && context.signal.aborted) {
              return { content: 'warpkit: cancelled' };
            }
            const mode = WARP_MODES.find(
              (m) => m.toLowerCase() === String((input && input.mode) || '').toLowerCase(),
            ) || 'Full';
            const mutating = ['apply', 'keys', 'identity', 'restore'].includes(action);
            let text;
            try {
              if (mutating && ctx.permission && ctx.permission.assert) {
                await ctx.permission.assert({
                  sessionID: context.sessionID,
                  agent: context.agent,
                  source: { type: 'tool', messageID: context.messageID, id: context.id },
                  action: 'warp-reset',
                  resources: [input.action],
                  save: [input.action],
                });
              }
              switch (action) {
                case 'status': text = warpStatus().text; break;
                case 'dry-run': text = warpDry({ mode, proxy: input && input.proxy }).text; break;
                case 'apply': text = warpApply({ mode, proxy: input && input.proxy }).text; break;
                case 'keys': text = warpApply({ mode: 'KeysOnly', proxy: input && input.proxy }).text; break;
                case 'identity': text = warpApply({ mode: 'Full', proxy: input && input.proxy }).text; break;
                case 'restore': text = warpRestore({ restoreId: input && input.restoreId }).text; break;
                default: text = `Unknown WARP action: ${action}`;
              }
            } catch (e) {
              text = `warpkit: ${errMsg(e)}`;
            }
            return { content: text };
          },
        }));
      }));
    } catch (e) {
      autoLog(`tool registration failed: ${errMsg(e)}`);
    }

    try {
      track(await ctx.session.hook('context', addPacks));
    } catch (e) {
      autoLog(`context hook registration failed: ${errMsg(e)}`);
    }
    try {
      track(await ctx.session.hook('compaction', addPacks));
    } catch (e) {
      autoLog(`compaction hook registration failed: ${errMsg(e)}`);
    }

    // RPC for the GUI toggle: the window cannot read state.json, so it asks the
    // server for the real on/off value and writes changes back through here.
    try {
      track(await ctx.rpc.register(WarpControl, {
        getAutoReset: async () => ({ enabled: Boolean(readState().autoReset) }),
        setAutoReset: async (input) => {
          // Be strict about the value: a missing/empty input must not silently
          // flip the flag to false (that is what made the button flick back).
          const raw = input && typeof input === 'object'
            ? (typeof input.enabled === 'boolean' ? input.enabled
              : input.input && typeof input.input.enabled === 'boolean' ? input.input.enabled
                : undefined)
            : undefined;
          if (typeof raw === 'boolean') {
            const next = setAutoReset(raw);
            if (!next) cancelGuardian('auto-reset turned off');
            return { enabled: next };
          }
          return { enabled: Boolean(readState().autoReset) };
        },
        runReset: async () => {
          // Explicit in-place route maintenance for the GUI/TUI button. It
          // never closes the app, never probes provider quotas, and returns an
          // explicit outcome instead of fire-and-forget.
          try {
            cancelGuardian('rpc explicit route maintenance');
            const r = await rotateInPlace('KeysOnly');
            return {
              ok: Boolean(r && r.ok),
              busy: Boolean(r && r.busy),
              outcome: r && r.ok ? 'MAINTAINED' : r && r.busy ? 'BUSY' : 'FAILED',
              message: (r && r.text) || (r && r.ok ? 'Route maintenance complete.' : 'Route maintenance failed.'),
            };
          } catch (e) {
            return {
              ok: false,
              busy: false,
              outcome: 'FAILED',
              message: `warpkit: ${errMsg(e)}`,
            };
          }
        },
      }));
    } catch (e) {
      autoLog(`RPC registration failed: ${errMsg(e)}`);
    }

    // Auto-reset primary path: the retry hook is awaited by the host and its
    // decision is mutable — classify the provider error, record cooldown /
    // Retry-After, and delay bounded hidden retries when quota-limited. No
    // WARP rotation happens here, so the session (and every subagent) never
    // leaves the process and quotas are not evaded.
    try {
      track(await ctx.session.hook('retry', async (event) => {
        if (event && event.error) await handleProviderError(event);
      }));
    } catch (e) {
      autoLog(`retry hook registration failed: ${errMsg(e)}`);
    }

    // Event fallback: session.step.failed is exactly what the desktop UI uses
    // for this error type, and it also covers paths that bypass the retry
    // controller (hop exhausted, hook unavailable). Those sessions settled
    // terminally, so rescue = snapshot + schedule synthetic resume at the
    // provider cooldown reset (never a WARP rotation).
    try {
      const controller = new AbortController();
      void (async () => {
        try {
          // session.error is not a known event type on newer servers, so only
          // subscribe to the one that carries the quota failure.
          const types = ['session.step.failed'];
          for await (const ev of ctx.event.subscribe({ types, signal: controller.signal })) {
            if (ev.type === 'session.step.failed') {
              const error = (ev.data && ev.data.error) || {};
              const sid = (ev.data && ev.data.sessionID) || ev.sessionID;
              if (classifyProviderError(error).kind === 'quota') {
                void rescueFailed(sid, `event:step.failed:${error.type || ''}`, error);
              }
            }
          }
        } catch (e) {
          if (!controller.signal.aborted) autoLog(`event subscription failed: ${errMsg(e)}`);
        }
      })();
      track({ dispose: () => controller.abort() });
    } catch (e) {
      autoLog(`event subscription registration failed: ${errMsg(e)}`);
    }

    // Success clears flip counts / resume marks / snapshot entries for that
    // session, so the next incident starts fresh.
    try {
      const controller = new AbortController();
      void (async () => {
        try {
          const types = ['session.execution.succeeded'];
          for await (const ev of ctx.event.subscribe({ types, signal: controller.signal })) {
            const sid = (ev.data && ev.data.sessionID) || ev.sessionID;
            if (!sid) continue;
            const id = String(sid);
            G.flips.reset(id);
            G.resumedAt.delete(id);
            if (guardian) guardian.clearPending(id);
            try {
              updateSnapshot((list) => list.filter((e) => e.sessionID !== id));
            } catch (_) {}
          }
        } catch (e) {
          if (!controller.signal.aborted) autoLog(`event subscription failed: ${errMsg(e)}`);
        }
      })();
      track({ dispose: () => controller.abort() });
    } catch (e) {
      autoLog(`event subscription registration failed: ${errMsg(e)}`);
    }

    return () => {
      for (const registration of disposers) {
        try {
          registration.dispose();
        } catch (_) {}
      }
    };
  },

  // OpenCode V1: same behaviors on the V1 hook names. Best-effort — V2 above
  // is the priority path.
  async server({ client } = {}) {
    return {
      config: async (config) => {
        if (!config.command) config.command = {};
        for (const [name, description] of COMMAND_DESCRIPTIONS) {
          config.command[name] = { description, template: '' };
        }
      },

      'experimental.chat.system.transform': async (_input, output) => {
        const state = readState();
        if (!state.autoApply) return;
        const text = renderPacks(activePacks(state));
        if (text && output && Array.isArray(output.system)) output.system.push(text);
      },

      'command.execute.before': async (input) => {
        const name = String((input && input.command) || '');
        if (!Object.prototype.hasOwnProperty.call(handlers, name)) return;
        let text;
        try {
          text = await runCommand(name, { text: (input && input.arguments) || '' });
        } catch (e) {
          text = `warpkit: ${errMsg(e)}`;
        }
        try {
          if (client && client.session && client.session.prompt) {
            await client.session.prompt({
              sessionID: input.sessionID,
              parts: [{ type: 'text', text }],
              synthetic: true,
            });
          }
        } catch (_) {}
      },
    };
  },
};
