#!/usr/bin/env node
// SessionEnd hook — sweep per-session state files (<sid>.json, <sid>.jsonl,
// legacy <sid>.recall.json, orphan *.tmp) and SKILL.state Σ files
// (~/.qwen/tmp/focus-memory/state/<sid>.json) that are OLDER THAN 7 DAYS,
// covering sessions that ended without a SessionEnd event (crash/kill).
//
// 2026-11-30: the per-session immediate deletion (sweepStale(0, sid) /
// sweepSigma(0, sid)) was REMOVED. SessionEnd also fires when the host
// process dies and the SAME session is resumed in a new process — immediate
// deletion wiped the live Σ mid-work (observed: σ deleted while the session
// kept running; the next strip then rendered from an empty σ). Residuals of
// ended/crashed sessions are fully covered by the 7-day sweep below; the
// files are KB-sized, so the lag is negligible.
// Best-effort: any failure is swallowed.

const fs = require('fs');
const state = require('./lib/state.js');
const skillstate = require('./lib/skillstate.js');

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

function main() {
  const raw = fs.readFileSync(0, 'utf8');
  try {
    // Drain stdin for hook-protocol compatibility. The event (incl.
    // session_id) is intentionally UNUSED — per-session immediate deletion
    // was removed (see header).
    JSON.parse(raw);
  } catch { return; }

  state.sweepStale(SEVEN_DAYS_MS);
  skillstate.sweepSigma(SEVEN_DAYS_MS);
}

main();
