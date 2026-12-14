#!/usr/bin/env node
// PostToolUse hook — repeat-call guard (loop detector).
//
// Failure mode guarded: the model gets stuck retrying the same tool call with
// identical arguments — re-reading the same file after a failed read, re-running
// the same search, re-issuing the same edit — burning turns without progress.
// (Matches the AGENTS.md rules "Same file read a 3rd time … = stop" and
// "At most 3 search calls per question": this hook enforces them mechanically.)
//
// Schema verified against qwen-code 1.0.0-preview.1 (binary string analysis,
// 2026-12-13):
//   - stdin: {session_id, cwd, hook_event_name:"PostToolUse", tool_use_id,
//     tool_name, tool_input, tool_response, permission_mode, agent_id?}
//   - stdout {"hookSpecificOutput":{"hookEventName":"PostToolUse",
//     "additionalContext":"..."}} → pendingHookOutputs(sourceType=
//     additionalContext) → hook_output attachment → rendered as
//     <system-reminder>PostToolUse hook additional context (tool: X): …
//     </system-reminder> → injected into the NEXT model context.
//     hookEventName is REQUIRED (missing → output rejected with
//     "hookSpecificOutput is missing required field hookEventName").
//   - stdout {"decision":"deny","reason":"..."} → isBlockingDecision() →
//     hook_blocking_error attachment → <system-reminder>…hook blocking
//     error…: reason</system-reminder> → model-visible. NOTE: PostToolUse
//     fires AFTER the tool ran — deny cannot un-execute the call; it marks
//     the result blocked and injects the correction signal. Hard prevention
//     (stopping the call before execution) would need a PreToolUse companion.
//
// Behavior (spec 2026-12-13, minimal implementation):
//   1. Record every successful tool call as (tool_name, sha256(tool_input))
//      in a per-session ring buffer of the last RING_SIZE(15) calls.
//   2. Same signature appearing THRESHOLD(3)+ times in the ring → detect.
//   3. First detection of a signature → advisory additionalContext warning
//      (once per episode).
//   4. Further same-signature calls ("이후에도 반복되면") → decision:"deny"
//      up to MAX_DENIES(3) per signature per session, then silent (fail-open
//      cap so the guard itself can never become an unbreakable blocker).
//   Episode reset: a same-signature call whose ring count < THRESHOLD clears
//   that signature's warn/deny state, so a later fresh episode warns again
//   instead of jumping straight to deny.
//
// State: <STATE_DIR>/<sid>.repeat.json — locked read-modify-write (withLock +
// atomicWrite from lib/state.js), swept by cleanup-session.js (7-day stale).
// Separate file from <sid>.json to avoid lock contention with the PreToolUse
// / UserPromptSubmit writers.
//
// Fail-open everywhere: any error → silent exit 0, session unaffected.
// Gate: FOCUSMEMORY_REPEATGUARD=off disables (default on; unset → on).
//
// Scope note: PostToolUse fires only for SUCCESSFUL tool calls (failures go
// to PostToolUseFailure), so this guard catches successful-call repetition
// (re-reads, re-searches, re-issued identical edits). Retry loops on FAILING
// calls are a different class — a PostToolUseFailure companion would cover
// them.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { STATE_DIR, withLock, atomicWrite, appendTelemetry } = require('./lib/state.js');
const { env } = require('./lib/config.js');

const RING_SIZE = 15;      // spec: keep the last 15 calls (was 10; increased to
                           // survive interleaved tool calls during multi-step work)
const THRESHOLD = 3;       // spec: 3+ identical occurrences → detect
const MAX_DENIES = 3;      // self-cap per signature per session (fail-open after)
const MAX_SIG_STATE = 100; // bound the sigState map (evict oldest episodes)
const MAX_MSG_CHARS = 700; // message budget — the guard must not bloat context

/**
 * Feature gate — active unless FOCUSMEMORY_REPEATGUARD is exactly "off".
 * Default-on: this is a protective guard (advisory warning first, capped
 * deny escalation, fail-open on any error), and the user asked for active
 * repetition monitoring.
 * @returns {boolean}
 */
function repeatGuardEnabled() {
  return env('FOCUSMEMORY_REPEATGUARD', 'on') !== 'off';
}

/**
 * Key-order-stable JSON stringify — identical arguments must hash identically
 * regardless of property insertion order (the model does not guarantee order).
 * @param {*} v
 * @returns {string}
 */
function stableStringify(v) {
  if (v === null || typeof v !== 'object') {
    const s = JSON.stringify(v);
    return s === undefined ? 'null' : s;
  }
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`;
}

/**
 * Short stable hash of a tool's arguments (loop-detection key component).
 * For run_shell_command, only the `command` field is hashed — the `description`
 * field varies per call even when the actual command is identical, which would
 * otherwise defeat loop detection (same command retried with different
 * descriptions = different signatures).
 * @param {*} input - event.tool_input (any shape, possibly undefined)
 * @param {string} toolName - event.tool_name (used to select which fields to hash)
 * @returns {string} 12-hex-char sha256 prefix
 */
function hashInput(input, toolName) {
  let target = input;
  if (toolName === 'run_shell_command' && input && typeof input === 'object' && !Array.isArray(input)) {
    // command가 같으면 같은 호출 — description은 부수적 메타데이터
    target = { command: input.command };
  }
  return crypto.createHash('sha256').update(stableStringify(target)).digest('hex').slice(0, 12);
}

/**
 * Absolute path of a session's repeat-guard state file.
 * @param {string} sessionId
 * @returns {string}
 */
function repeatFile(sessionId) {
  return path.join(STATE_DIR, `${sessionId}.repeat.json`);
}

/**
 * Read a session's repeat state; missing or corrupt file yields empty state.
 * @param {string} sessionId
 * @returns {{ring: Array, sigState: object}}
 */
function loadRepeat(sessionId) {
  try {
    const raw = JSON.parse(fs.readFileSync(repeatFile(sessionId), 'utf8'));
    return {
      ring: Array.isArray(raw.ring) ? raw.ring : [],
      sigState: raw.sigState && typeof raw.sigState === 'object' ? raw.sigState : {},
    };
  } catch {
    return { ring: [], sigState: {} };
  }
}

/**
 * Build the advisory warning (step 3/4 — model-visible via additionalContext).
 * @param {string} toolName
 * @param {number} count - occurrences in the ring (including this call)
 * @returns {string}
 */
function buildWarning(toolName, count) {
  const msg = `[FocusMemory repeat-guard] Identical call repeated: \`${toolName}\` has now been called ${count} times with the SAME arguments within your last ${RING_SIZE} tool calls. Repeating an unchanged call will not change the outcome. If you are stuck, change approach: vary the arguments, use a different tool, inspect the previous result or error output, or surface the blocker to the user instead of retrying. Further identical calls will be marked blocked.`;
  return msg.length > MAX_MSG_CHARS ? `${msg.slice(0, MAX_MSG_CHARS)}…` : msg;
}

/**
 * Build the deny reason (step 5 — model-visible via hook_blocking_error).
 * @param {string} toolName
 * @param {number} count - occurrences in the ring (including this call)
 * @param {number} denies - deny count for this signature so far
 * @returns {string}
 */
function buildDenyReason(toolName, count, denies) {
  const msg = `[FocusMemory repeat-guard] BLOCKED: \`${toolName}\` was called with identical arguments for the ${count}th time in your last ${RING_SIZE} calls, after the repeat warning was ignored (deny ${denies}/${MAX_DENIES} for this signature). Do NOT retry this call. Change approach: different arguments, a different tool, or report the blocker to the user.`;
  return msg.length > MAX_MSG_CHARS ? `${msg.slice(0, MAX_MSG_CHARS)}…` : msg;
}

/**
 * PostToolUse entry — record the call, detect repetition, warn once, then
 * escalate to deny (self-capped). Silent (exit 0, no stdout) when nothing to
 * report or on any failure.
 * @returns {void}
 */
function main() {
  if (!repeatGuardEnabled()) return;

  let event;
  try {
    event = JSON.parse(fs.readFileSync(0, 'utf8'));
  } catch {
    return;
  }
  const sessionId = event.session_id;
  const toolName = event.tool_name;
  if (!sessionId || !toolName) return;

  const h = hashInput(event.tool_input, toolName);
  const sig = `${toolName}:${h}`;
  const now = Date.now();

  let outcome = null;
  try {
    const file = repeatFile(sessionId);
    withLock(file, () => {
      const st = loadRepeat(sessionId);
      const ring = st.ring.slice(-(RING_SIZE - 1));
      ring.push({ t: toolName, h, ts: now });
      const count = ring.filter((e) => e && e.t === toolName && e.h === h).length;
      const sigState = st.sigState;
      let action = 'silent';
      let denies = 0;
      if (count < THRESHOLD) {
        // Not (yet) an episode — clear stale warn/deny state so a later fresh
        // episode warns again instead of jumping straight to deny.
        if (sigState[sig]) delete sigState[sig];
      } else if (!sigState[sig] || !sigState[sig].warned) {
        sigState[sig] = { warned: true, denies: 0, firstTs: now };
        action = 'warn';
      } else {
        denies = Number.isFinite(sigState[sig].denies) ? sigState[sig].denies : 0;
        if (denies < MAX_DENIES) {
          sigState[sig].denies = denies + 1;
          denies += 1;
          action = 'deny';
        } else {
          action = 'capped'; // fail-open: guard stops blocking, telemetry only
        }
      }
      // Bound the sigState map — evict oldest episodes first.
      const keys = Object.keys(sigState);
      if (keys.length > MAX_SIG_STATE) {
        keys.sort((a, b) => (sigState[a].firstTs || 0) - (sigState[b].firstTs || 0));
        for (const k of keys.slice(0, keys.length - MAX_SIG_STATE)) delete sigState[k];
      }
      atomicWrite(file, JSON.stringify({ ring, sigState }));
      outcome = { action, count, denies };
    });
  } catch {
    return; // fail-open
  }

  if (!outcome) return;
  if (outcome.action === 'silent') return;

  appendTelemetry({
    ts: now, session_id: sessionId, hook: 'posttool-repeat-guard',
    event: outcome.action, tool: toolName, sig, count: outcome.count,
  });

  if (outcome.action === 'warn') {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PostToolUse',
        additionalContext: buildWarning(toolName, outcome.count),
      },
    }));
  } else if (outcome.action === 'deny') {
    process.stdout.write(JSON.stringify({
      decision: 'deny',
      reason: buildDenyReason(toolName, outcome.count, outcome.denies),
    }));
  }
  // 'capped' → silent by design (telemetry above records it)
}

main();