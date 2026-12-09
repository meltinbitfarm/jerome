// `jerome heartbeat [dir]` and `jerome heartbeat run <slot>`: one scheduled run of the lead agent (D6, D73, D118),
// started by launchd. It goes through cheap checks first and stops at the first that fails, leaving its run in the
// database with the reason (D13): lock, trust, provisional PROJECT.md, the repository's start state (D119), doctor,
// limits, a zero-token check for changes, a triage on Haiku, and only then the lead agent, in a new session, within
// its caps and its max duration. Every run of the lead agent ends with a check of the state it left (D120), and
// what goes wrong becomes an alert (D121), notified until it closes (D128); a tool the run was refused is one (D129).
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, fstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { basename, dirname, join, resolve } from 'node:path';
import { pushRepos } from './push.js';
import { MARKER, readMarker } from './template.js';
import { openDb, dbPath } from './db.js';
import { isTrusted } from './limits.js';
import { isUnlocked } from './unlocked.js';
import { isProvisional } from './brief.js';
import { runDoctor, openBudget } from './doctor.js';
import { readAccount, recordWindows, WINDOWS } from './account.js';
import { globalLimits, projectStatus, projectOver } from './budget.js';

export { globalLimits };
import { DEFAULT_CAPS, jobLabel, logPath } from './schedule.js';
import { openRequest } from './request.js';
import { closeSession } from './hooks.js';
import { findTranscript } from './delegations.js';
import { runClaudeAsync } from './claude.js';
import { startProgress, actionOf } from './progress.js';
import { settingsPath } from './profile.js';
import { serviceFolder, recordResultUsage } from './docs.js';
import { DIGEST } from './digest.js';
import { STATE, isLegacy } from './paths.js';
import { areaPlan } from './areas.js';
import { transcriptMeter, capTokens } from './meter.js';
import { checkPages, saveHashes, watchedPages } from './watch.js';
import { n } from './state.js';
import { heartbeatConfig, runAllowed } from './heartbeatconfig.js';
import { acquireLock, releaseLock, cacheDir, startState, carryState, OWN_MESSAGE, isOwnFile, endCheck, digestLines, currentBranch, uncommitted, readResume, writeResume, clearResume, overrideToday, readCapped, writeCapped, clearCapped, markBudget, clearBudget, WRAP_UP_AT, unmergedWorkBranches } from './runstate.js';
import { raiseAlert, resolveAlerts, sameAsBefore, capStop, capsBefore, lostRuns } from './alerts.js';
import { announceAlerts } from './announce.js';
import { t, lang, leadLanguageLine, englishName } from './i18n.js';
import { waitingItems, writeWaiting } from './waiting.js';
import { plainNow } from './plain.js';
import { activeSession, ACTIVE_MINUTES } from './activity.js';
import { notify } from './notify.js';
import { openNotes, notesBlock, NOTES_RULE, urgentWaiting } from './notes.js';
import { sweepLostRuns, processStart, INTERACTIVE_HOURS } from './lostruns.js';
import { governorSettings, currentPace } from './governor.js';
import { directorMode, grantedPermit } from './directormode.js';
import { storeKey, cloneRoot } from './store.js';
import { refreshQuota } from './quota.js';
import { modelFor } from './pacing.js';
import { answersToRecord } from './answers.js';

export async function heartbeat(dirArg, { env = process.env, now = new Date(), maxTokens = null, maxTurns = null, slot: slotName = null, fill = false, permit: permitId = null } = {}) {
  const dir = resolve(dirArg);
  const log = projectLog(dir);
  if (isLegacy(dir) && !existsSync(join(dir, MARKER))) {
    // A project from before D87: nothing can be recorded until it moves to .jerome/ (D89).
    log('not started: this project uses the layout from before .jerome/; run `jerome update` to move it');
    notify(env, dir, 'Heartbeat not started: run `jerome update` to move the project to .jerome/');
    return 1;
  }
  if (!existsSync(join(dir, MARKER))) {
    log(`not started: ${dir} is not a Jérôme project`);
    return 1;
  }
  if (!existsSync(dbPath(dir))) {
    // A project that moved finds no database at its new path (D93): doctor relinks it, with a person's choice.
    log('not started: the project has no database; run `jerome doctor` (it relinks the database of a project that moved)');
    notify(env, dir, 'Heartbeat not started: run `jerome doctor`');
    return 1;
  }
  const settings = readMarker(dir).heartbeat ?? {};
  const { config } = heartbeatConfig(dir);
  // Caps given for this run only (D108) take the place of the project's, which stay as they are.
  const caps = { maxTokens: maxTokens ?? settings.maxTokens ?? DEFAULT_CAPS.maxTokens, maxTurns: maxTurns ?? settings.maxTurns ?? DEFAULT_CAPS.maxTurns, once: maxTokens !== null || maxTurns !== null };
  const given = { tokens: maxTokens !== null, turns: maxTurns !== null };
  // Saved with the run (D115): the live view shows the run's tokens against them, `jerome projects` knows a trial.
  const run = startRun(dir, now, caps, slotName, fill);
  const record = { mode: null, exitCode: null, outcome: null };
  const finish = (status, reason, { request = null, alert = false, alertKey = undefined, rules = null, pause = false } = {}) => {
    const ended = endRun(dir, run, status, reason, request, record);
    const flags = [record.mode, slotName ? `slot ${slotName}` : null, fill ? 'fill' : null, `${Math.round((Date.now() - now.getTime()) / 60_000)} min`,
      record.exitCode !== null ? `exit ${record.exitCode}` : null, record.outcome ? `end check ${record.outcome.ok ? 'ok' : 'failed'}` : null].filter(Boolean);
    log(`${status} [${flags.join(', ')}]: ${reason}${ended.request ? ` (decision request R${ended.request})` : ''}`);
    if (ended.request) notify(env, dir, t('request.notice', { id: ended.request, question: request.question }, lang(env)), { outbox: false });
    // A task stopped twice by its caps waits for the user's answer (D199): its runs do nothing meanwhile.
    if (ended.request && request.capped) writeCapped(dir, { task: request.capped, waiting: ended.request, at: new Date().toISOString() });
    // No silent skips (D121): a broken state is an alert at once, any other block or failure on its second time. The
    // user hears of it only when it lasts (D160), from announceAlerts.
    const db = openDb(dir);
    try {
      // A lock, a pause for a limit, which ends by itself, or a governor that changed its mind before a fill run started
      // (D142) is nothing to call the user for.
      const raise = !pause && (alert || (['blocked', 'stopped', 'failed'].includes(status) && !/^(locked|governor:)/.test(reason) && (capStop(reason) ? capsBefore(db, run.id) : sameAsBefore(db, run.id, reason))));
      if (raise) {
        const a = raiseAlert(db, { reason, key: alertKey, runId: run.id, count: alert ? 1 : 2, rules });
        log(`alert A${a.id}${a.isNew ? '' : `, ${lostRuns(a)}`}: ${reason}`);
      } else if (status === 'done') resolveAlerts(db);
    } finally {
      db.close();
    }
    announceAlerts(dir, { env, config, now: new Date(), log });
    return 0;
  };

  if (slotName && !config.slots.some((s) => s.name === slotName)) {
    return finish('blocked', `no slot "${slotName}" in .jerome/project.json: run \`jerome heartbeat install\` again`, { alert: true });
  }
  const slot = config.slots.find((s) => s.name === slotName) ?? null;
  // A session the user is working in comes first (D187): no heartbeat starts beside it. A slot's run, which has its
  // time, waits for the session to rest, at most SESSION_WAIT_MIN, holding no lock meanwhile, then starts anyway; the
  // run's start is moved to then, so its duration counts from there.
  if (activeSession(dir, { now })) {
    if (!slot) return finish('blocked', `session in use: an interactive session of this project was active in the last ${ACTIVE_MINUTES} min, and has the project to itself (D187)`, { pause: true });
    const until = Date.now() + (Number(env.JEROME_SESSION_WAIT_MS) || SESSION_WAIT_MIN * 60_000);
    log(`slot ${slot.name}: waiting for the interactive session in use to rest (D187)`);
    while (Date.now() < until && activeSession(dir)) await new Promise((r) => setTimeout(r, Number(env.JEROME_SESSION_POLL_MS) || 60_000));
    now = new Date();
    moveRunStart(dir, run, now);
  }
  const lock = acquireLock(dir);
  if (!lock) return finish('blocked', 'locked: another heartbeat of this project is running');
  // With the lock held, any other heartbeat of the project still marked running died without closing its run (D136).
  for (const lost of sweepLostRuns(dir, { ownRun: run.id, now })) announceLost(dir, env, config, log, lost);
  // A run stopped from outside (Ctrl+C on a run by hand, launchd unloading the job) stops its lead agent too.
  const stopper = { stop: null };
  const onSignal = () => stopper.stop?.('interrupted');
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    const checked = await checks(dir, config);
    if (checked.carried) log(`Jérôme's files committed before the run: ${checked.carried.join(', ')}`);
    for (const w of checked.warned ?? []) log(`doctor warning, not stopping the run: ${w}`);
    if (checked.reason) return finish('blocked', checked.reason, checked);
    const start = checked.start;
    record.mode = start.mode;
    const carried = checked.carried ? ` (Jérôme's files committed: ${checked.carried.join(', ')})` : '';

    // Limits (D84, D124): a window at or over its limit pauses heartbeats, at zero tokens, until it resets; the project
    // may set its own thresholds on the windows, and an override lifts all of it for the day. The user is notified
    // once per pause, not at every heartbeat (D85).
    let note = carried;
    // The quota governor (D141, D142), when on: a fill run starts only on a go, in case the verdict changed since the
    // watchdog asked; any heartbeat holds at the 5-hour cap and at the reserve kept for the user, but a slot's run
    // is not held for being ahead of the pace: it was scheduled on purpose. The fixed limits below stay a ceiling.
    // With Jérôme Director deciding (D148, D149), its settings take the place of the local governor's; a run on its
    // permit was decided there, and a slot's run with no permit asks it first: queued, it ends with no alert and the
    // Director grants it later; with no answer it goes on as in local mode.
    let model = settings.model ?? 'opus';
    const directed = directorMode(env, now);
    const permit = permitId !== null ? grantedPermit(permitId) : null;
    if (permitId !== null && (!permit || permit.dropped || realDir(permit.dir) !== realDir(dir) || (permit.slot ?? null) !== slotName || (permit.kind === 'fill') !== fill)) {
      return finish('blocked', `director: permit ${permitId} is not one this Mac accepted for this run`, { pause: true });
    }
    if (permit) {
      model = permit.model;
      config.maxMinutes = Math.min(config.maxMinutes, permit.maxMinutes);
      note += ` (on the Director's permit ${permitId})`;
    }
    // An urgent note of the user's that no run has taken yet (D216): the run goes past the paces and the reserve, and
    // stops only at the 5-hour cap and the fixed limits.
    const urgent = (() => {
      const db = openDb(dir);
      try {
        return urgentWaiting(db);
      } finally {
        db.close();
      }
    })();
    if (urgent) note += ' (urgent note)';
    const governed = governorSettings().on || Boolean(directed) || Boolean(permit);
    if (governed) {
      const p = currentPace(readAccount(), now, directed?.settings);
      if (fill && !permit && p.verdict !== 'go' && !(urgent && p.kind !== 'cap')) return finish('blocked', `governor: ${p.why}`);
      // A slot's run with an urgent note to take does not ask to be queued (D216).
      if (slot && !permit && !urgent && directed?.mode === 'directed' && !overrideToday(dir, now)) {
        const { askDirector } = await import('./directorlink.js');
        const a = await askDirector(storeKey(cloneRoot(dir)), slot.name, env);
        if (a.queued) return finish('blocked', `governor: queued by the Director, ${a.why}; it starts the slot as soon as there is room`, { pause: true });
        if (a.error) note += ` (the Director did not answer: ${a.error})`;
        else if (a.permit) note += ` (on the Director's permit ${a.permit})`;
      }
      if (!fill && !permit && (p.kind === 'cap' || (p.kind === 'reserve' && !urgent)) && !overrideToday(dir, now)) {
        return finish('blocked', `governor: ${p.why}`, { pause: true });
      }
      const other = permit ? null : modelFor(model, p.avoid);
      if (other) {
        model = other.model;
        note += ` (${other.why})`;
      }
    } else if (fill && !urgent) return finish('blocked', 'governor: off');
    if (overrideToday(dir, now)) note += ' (quota override for today)';
    else {
      const account = readAccount();
      const quota = { ...(config.quota.fiveHour ? { five_hour: config.quota.fiveHour } : {}), ...(config.quota.sevenDay ? { seven_day: config.quota.sevenDay } : {}) };
      const limits = globalLimits(now, { ...account, limits: { ...account.limits, ...quota } });
      if (limits.over) {
        return finish('blocked', limits.over, { pause: true });
      }
      const db = openDb(dir);
      let project;
      try {
        project = projectOver(projectStatus(dir, db, now));
      } finally {
        db.close();
      }
      if (project) {
        return finish('blocked', project.reason, { pause: true });
      }
      if (limits.note) note += ` (${limits.note})`;
    }

    // RESUME (D119): half-done work is finished or dropped before anything new, with no triage.
    if (start.mode === 'resume') {
      // Work stopped twice by its caps (D199): no run until the user answers, then the answer goes with the next.
      let stopped = readCapped(dir);
      let told = null;
      if (stopped?.waiting) {
        if (openRequests(dir).some((r) => r.id === stopped.waiting)) return finish('blocked', `waiting for the answer to R${stopped.waiting} before resuming: ${start.why}${note}`, { pause: true });
        told = cappedAnswer(dir, stopped.waiting);
        clearCapped(dir);
        stopped = null;
      }
      const lead = await leadRun(dir, run, { label: `resume: ${start.why}`, prompt: leadPrompt(null, null, openRequests(dir), { config, slot, resume: start.why, capped: stopped?.task ?? null, cappedAnswer: told, notes: projectNotes(dir), answers: answersToRecord(dir), push: isUnlocked(dir, 'push'), pushRepos: Object.keys(pushRepos(dir)).map((r) => basename(r)) }) }, caps, given, model, env, config, stopper, record, slot, governed);
      let request = null;
      if (lead.status === 'stopped' && capStop(lead.reason) && !caps.once) {
        if (stopped) request = { ...(await cappedRequest(stopped.task, lead.reason, lang(env), { twice: true })), capped: stopped.task };
        else writeCapped(dir, { task: start.why, at: new Date().toISOString() });
      } else if (lead.status === 'done') clearCapped(dir);
      return finish(lead.status, `resume: ${start.why} → ${lead.reason}${note}`, { alert: lead.alert, alertKey: lead.alertKey, rules: lead.rules, request });
    }

    // Areas (D100): those paused, held up by an open request, or whose pace has not come round are left out here,
    // at zero tokens; the triage chooses among the others.
    const db3 = openDb(dir);
    let plan;
    try {
      // An urgent note is not held back by an area's pace either (D216), as a fill run is not.
      plan = areaPlan(dir, db3, now, { fill: fill || Boolean(urgent) });
    } finally {
      db3.close();
    }
    // The pages areas follow (D111), fetched at zero tokens and saved for their agents to read whole; an area with
    // Trigger: watch is due only when one of them changed.
    for (const a of plan.due.filter((x) => watchedPages(dir, x.name).length)) {
      a.watch = await checkPages(dir, a.name, jobLabel(dir));
      if (a.watch.outside.length) note += ` (${a.name}: skipped outside the WebFetch domains: ${a.watch.outside.join(', ')})`;
      if (a.trigger === 'watch' && (a.watch.unreachable || !a.watch.changed)) plan.skipped.push({ name: a.name, why: a.watch.unreachable ? `page unreachable: ${a.watch.unreachable}` : 'pages unchanged' });
    }
    plan.due = plan.due.filter((a) => !plan.skipped.some((s) => s.name === a.name));
    if (!plan.due.length) return finish('done', `no area due: ${plan.skipped.map((a) => `${a.name} ${a.why}`).join(' · ')}${note}`);

    const fingerprint = projectFingerprint(dir, plan.due.map((a) => a.name), slot?.name, fill);
    const last = readLast(dir);
    // A fill run that finds nothing to take writes the project's backlog instead (D208), at most once in REFILL_MS: the
    // quota left at the reset is lost, and a project that grows by itself always has more to do.
    const refilledAt = last?.refilledAt ?? null;
    const canRefill = fill && !(Date.parse(refilledAt ?? '') > now.getTime() - REFILL_MS);
    const known = last?.fingerprint === fingerprint && last.verdict === 'no work';
    // open.md over its budget (doctor's check) is the task, before the triage reads it whole: its closed entries go to
    // archive.md, as the lead agent's rules say. Not before an urgent note, and at most once in ARCHIVE_MS, since what
    // is left over may all be open.
    const open = openBudget(dir);
    const archivedAt = last?.archivedAt ?? null;
    if (open.over && !urgent && !(Date.parse(archivedAt ?? '') > now.getTime() - ARCHIVE_MS)) {
      const area = plan.due[0];
      const task = archiveTask(open);
      const prompt = leadPrompt(task, plan.implicit ? null : area, area.requests, { config, slot, notes: projectNotes(dir), fill, answers: answersToRecord(dir), push: isUnlocked(dir, 'push'), pushRepos: Object.keys(pushRepos(dir)).map((r) => basename(r)) });
      const lead = await leadRun(dir, run, { label: 'lead agent: archive open.md', prompt }, caps, given, model, env, config, stopper, record, slot, governed);
      writeLast(dir, { ...(last ?? {}), fingerprint: null, verdict: 'work', at: new Date().toISOString(), archivedAt: now.toISOString() });
      return finish(lead.status, `${lead.status === 'done' ? `archive: ${task}` : lead.reason}${note}`, { alert: lead.alert, alertKey: lead.alertKey, rules: lead.rules });
    }
    if (known && !canRefill) return finish('done', `no changes since the last heartbeat${note}`);

    let triage = known ? { work: false } : await runTriage(dir, run, env, plan, slot, fill);
    if (triage.verdict) saveVerdict(dir, run, triage.verdict);
    if (triage.error) return finish('failed', `triage: ${triage.error}${note}`);
    // What holds the project up and only the user can do (D209): kept while the triage finds no task, told once on
    // Telegram when it changes; a task found clears it.
    if (!known) {
      const told = writeWaiting(dir, triage.work ? [] : triage.waiting ?? [], now);
      if (told) notify(env, dir, t('waiting.told', { project: basename(dir), items: told }, lang(env)));
    }
    if (!triage.work && canRefill) triage = { work: true, area: plan.due[0].name, task: REFILL_TASK, refill: true };
    if (!triage.work) {
      writeLast(dir, { fingerprint, verdict: 'no work', at: now.toISOString(), refilledAt });
      return finish('done', `no work: ${triage.reason ?? 'nothing to do'}${note}`);
    }
    const area = plan.due.find((a) => a.name === triage.area);
    setRunArea(dir, run, area.name);

    const prompt = leadPrompt(triage.task, plan.implicit ? null : area, area.requests, { config, slot, notes: projectNotes(dir), fill, refill: triage.refill === true, answers: answersToRecord(dir), push: isUnlocked(dir, 'push'), pushRepos: Object.keys(pushRepos(dir)).map((r) => basename(r)) });
    const lead = await leadRun(dir, run, { label: `lead agent: ${triage.task}`, prompt }, caps, given, model, env, config, stopper, record, slot, governed);
    writeLast(dir, { fingerprint: projectFingerprint(dir, [], null, fill), verdict: 'work', at: new Date().toISOString(), refilledAt: triage.refill ? now.toISOString() : refilledAt });
    // The pages' new hashes count only once the area's heartbeat has done its work (D111).
    if (lead.status === 'done' && area.watch) saveHashes(jobLabel(dir), area.name, area.watch.pending);
    // A task stopped by its caps is not tried again by itself (D182): the user is asked at once, and while the request
    // is open the triage leaves the task, which depends on it. Caps given for one run only are a trial, not asked.
    // Since D199, the first stop is not asked when the run left work to go on from: the next run resumes it, told so.
    const capped = lead.status === 'stopped' && capStop(lead.reason) && !caps.once;
    let request = null;
    if (capped && (readResume(dir) || unmergedWorkBranches(dir, config).length)) writeCapped(dir, { task: triage.task, at: new Date().toISOString() });
    else if (capped) request = await cappedRequest(triage.task, lead.reason, lang(env));
    else if (lead.status === 'done') clearCapped(dir);
    return finish(lead.status, `${lead.status === 'done' ? `${plan.implicit ? '' : `${area.name}: `}${triage.task}` : lead.reason}${note}`, { alert: lead.alert, alertKey: lead.alertKey, rules: lead.rules, request });
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    releaseLock(lock);
  }
}

// The lead agent's run and what follows it, the same in both modes: the session closed, the requests it opened
// notified, the end check (D120), the RESUME flag set or cleared, and a tree left on a branch tidied (D112).
async function leadRun(dir, run, { label, prompt }, caps, given, model, env, config, stopper, record, slot, governed = false) {
  const before = openRequests(dir);
  const digestBefore = digestLines(dir);
  const maxMs = config.maxMinutes * 60_000;
  // With the governor on, the windows before and after the lead agent (D143): what a run costs, learnt run by run.
  const windowsBefore = governed ? quotaPoints(await refreshQuota({ env })) : null;
  const lead = await runLead(dir, run, { label, prompt }, caps, model, env, maxMs, stopper, [...runAllowed(config, slot), ...LEAD_TOOLS]);
  if (windowsBefore) saveQuota(dir, run, { model, before: windowsBefore, after: quotaPoints(await refreshQuota({ env, force: true })) });
  closeSession(dir, { session_id: run.sessionId, transcript_path: findTranscript(run.sessionId), reason: 'heartbeat' });
  const opened = openRequests(dir).filter((r) => !before.some((b) => b.id === r.id));
  for (const r of opened) notify(env, dir, t('request.notice', { id: r.id, question: r.question }, lang(env)), { outbox: false });

  // Jérôme's own files left uncommitted on main (a hook rewritten, project.json) are committed, not a failure (D158).
  carryState(dir, config, null, OWN_MESSAGE);
  const check = endCheck(dir, config, { digestBefore, exitCode: lead.exitCode, timedOut: lead.timedOut, stopped: lead.capped || lead.interrupted || lead.subtype === 'error_max_turns', maxMinutes: config.maxMinutes, interactive: interactiveAlongside(dir, run) });
  record.exitCode = lead.exitCode;
  record.outcome = check;
  const failed = check.failures.join('; ');
  let tidy = '';
  if (check.ok) clearResume(dir);
  else {
    writeResume(dir, { since: new Date().toISOString(), runId: run.id, reason: failed, branch: currentBranch(dir) });
    // Back to main when the tree is clean, keeping a branch with commits for the next run, which the flag points to.
    tidy = tidyTree(dir, config.mainBranch);
  }
  const notes = check.notes.length ? ` (${check.notes.join('; ')})` : '';
  // One open alert for a run that ended badly, whatever stopped it, counted again while the next runs do too.
  const result = (status, reason, alert = !check.ok, alertKey = lead.timedOut ? 'max duration' : 'end check') => ({ status, reason, alert, alertKey });
  const after = check.ok ? '' : `; end check: ${failed}${tidy}; next run resumes`;
  if (lead.capped) return result('stopped', `token cap: ${lead.tokens.toLocaleString('en')} tokens over ${caps.maxTokens.toLocaleString('en')}${capDetail(given.tokens, lead.byAgent)}${after}`, false);
  if (lead.subtype === 'error_max_turns') return result('stopped', `turn cap: ${caps.maxTurns} turns${given.turns ? ' (this run)' : ''}${after}`, false);
  if (lead.timedOut) return result('stopped', `max duration: ${config.maxMinutes} min, process tree stopped${after}`, true);
  if (lead.interrupted) return result('stopped', `interrupted${after}`);
  if (lead.error) return result('failed', `${lead.error}${after}`);
  // A run refused a tool the user can allow did not do what it was asked, whatever its end check says (D129). A
  // command is not one (D204): every command is given since D159, so one refused anyway was refused by Claude Code's
  // own checks (a cd out of the project, a heredoc), which no rule lifts, and the lead agent goes another way; the
  // run ends on its end check like any other.
  const denied = lead.denied.filter((r) => !isCommand(r));
  if (denied.length) {
    return { ...result('blocked', `permission denied for ${denied.slice(0, 3).join(', ')}${denied.length > 3 ? `, and ${denied.length - 3} more` : ''}: add the rules to heartbeat.allow in .jerome/project.json${after}`, true, 'permission denied'), rules: denied };
  }
  const refused = lead.denied.length ? `; refused by Claude Code: ${lead.denied.slice(0, 2).join(', ')}` : '';
  if (!check.ok) return result('failed', `end check: ${failed}${tidy}${refused}; next run resumes`);
  return result('done', `done${notes}`);
}

// The request for a task stopped by its caps (D182): what stopped, in plain words, and the ways on.
async function cappedRequest(task, reason, code, { twice = false } = {}) {
  task = (await plainNow(task, code)) ?? task;
  const cap = reason.match(/^(token|turn) cap: ([\d,]+ tokens over [\d,]+|\d+ turns)/);
  return {
    question: t('capped.question', { twice, task: String(task).slice(0, 300), cap: cap?.[1] === 'turn' ? t('capped.turns', { n: cap[2].split(' ')[0] }, code) : t('capped.tokens', { n: cap?.[2].split(' over ')[1] ?? '' }, code) }, code),
    options: t('capped.options', {}, code),
    recommendation: t('capped.recommendation', {}, code),
  };
}

// The user's answer to the request of a task stopped twice by its caps, for the run that resumes it (D199): the request
// is not in open.md, so the lead agent hears of it only here. Null when it was dropped.
function cappedAnswer(dir, id) {
  const db = openDb(dir);
  try {
    const r = db.prepare("SELECT question, answer FROM requests WHERE id = ? AND status = 'answered'").get(id);
    return r ? { id, question: r.question, answer: r.answer } : null;
  } finally {
    db.close();
  }
}

// Whether an interactive session of the project was open while this heartbeat ran (D122).
function interactiveAlongside(dir, run) {
  const db = openDb(dir);
  try {
    const since = new Date(Date.now() - INTERACTIVE_HOURS * 3_600_000).toISOString();
    const started = db.prepare('SELECT started_at FROM runs WHERE id = ?').get(run.id)?.started_at ?? since;
    return db.prepare("SELECT count(*) n FROM runs WHERE kind = 'interactive' AND started_at >= ? AND (status = 'running' OR ended_at >= ?)").get(since, started).n > 0;
  } finally {
    db.close();
  }
}

// The runner's lines go to the project's log (D118): under launchd, standard output already is that file; run by
// hand, they are written to both.
function projectLog(dir) {
  const file = logPath(jobLabel(dir));
  let toFile = true;
  try {
    const out = fstatSync(1);
    const log = statSync(file);
    toFile = !(out.dev === log.dev && out.ino === log.ino);
  } catch {
    // No log yet: it is created below.
  }
  return (line) => {
    const text = `${new Date().toISOString()} ${basename(dir)} ${line}`;
    console.log(text);
    if (!toFile) return;
    try {
      mkdirSync(dirname(file), { recursive: true });
      appendFileSync(file, `${text}\n`);
    } catch {
      // The log is a convenience: the run is in the database.
    }
  };
}

// One row per heartbeat (D13). Its session id is given to Claude Code, so the hooks of the lead agent's session
// update this same row instead of adding one.
function moveRunStart(dir, run, at) {
  const db = openDb(dir);
  try {
    db.prepare('UPDATE runs SET started_at = ? WHERE id = ?').run(at.toISOString(), run.id);
  } finally {
    db.close();
  }
}

function startRun(dir, now, caps, slot, fill = false) {
  const db = openDb(dir);
  try {
    const sessionId = randomUUID();
    // The runner's process, so a run it leaves behind when it dies can be told from one going on (D136).
    const id = Number(db.prepare("INSERT INTO runs (session_id, kind, started_at, status, caps, slot, pid, pid_started, fill) VALUES (?, 'heartbeat', ?, 'running', ?, ?, ?, ?, ?)")
      .run(sessionId, now.toISOString(), JSON.stringify(caps), slot, process.pid, processStart(process.pid), fill ? 1 : 0).lastInsertRowid);
    return { id, sessionId };
  } finally {
    db.close();
  }
}

// After a run whose end check failed (D112, D120): with a clean tree, back to main, naming the branch left and
// deleting it only when it holds no commits of its own; with changes, nothing is touched, and the next run resumes
// from there.
function tidyTree(dir, start) {
  const git = (...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  const branch = currentBranch(dir);
  const dirty = uncommitted(dir);
  if (dirty?.length || git('status', '--porcelain').stdout.split('\n').some((l) => l.startsWith('??') && !l.includes(DIGEST))) return `; changes left on ${branch}`;
  if (!start || !branch || branch === start) return '';
  const ahead = Number(git('rev-list', '--count', `${start}..${branch}`).stdout.trim()) || 0;
  if (git('switch', '-q', start).status !== 0) return `; left on branch ${branch}`;
  if (!ahead) {
    git('branch', '-q', '-D', branch);
    return `; branch ${branch} left, no commits: removed, back on ${start}`;
  }
  return `; branch ${branch} left, ${ahead} ${ahead === 1 ? 'commit' : 'commits'}: kept, back on ${start}`;
}

// " (this run; main 58k, developer 110k)": whether the cap was given for this run, and who used the tokens.
function capDetail(once, byAgent) {
  const split = Object.entries(byAgent ?? {}).sort((a, b) => b[1] - a[1]).map(([agent, t]) => `${agent} ${n(t)}`).join(', ');
  const parts = [once ? 'this run' : null, split || null].filter(Boolean);
  return parts.length ? ` (${parts.join('; ')})` : '';
}

// The lead agent's process, the leader of its process group (D136): stopped with its group if it outlives the runner.
function setLead(dir, run, pid) {
  const db = openDb(dir);
  try {
    db.prepare('UPDATE runs SET lead_pid = ?, lead_started = ? WHERE id = ?').run(pid, processStart(pid), run.id);
  } finally {
    db.close();
  }
}

// A lost heartbeat (D136) is an alert at once; the user hears of it when it lasts, like the others (D160).
export function announceLost(dir, env, config, log, lost) {
  log(`run ${lost.id} closed, ${lost.reason}`);
  announceAlerts(dir, { env, config, log });
}

// The 5-hour and 7-day points of a reading, as saved with a run.
function quotaPoints(account) {
  return Object.fromEntries(WINDOWS.filter((w) => account.windows?.[w]).map((w) => [w, account.windows[w].used]));
}

function saveQuota(dir, run, quota) {
  const db = openDb(dir);
  try {
    db.prepare('UPDATE runs SET quota = ? WHERE id = ?').run(JSON.stringify(quota), run.id);
  } finally {
    db.close();
  }
}

function saveVerdict(dir, run, verdict) {
  const db = openDb(dir);
  try {
    db.prepare('UPDATE runs SET triage = ? WHERE id = ?').run(JSON.stringify(verdict), run.id);
  } finally {
    db.close();
  }
}

function setRunArea(dir, run, area) {
  const db = openDb(dir);
  try {
    db.prepare('UPDATE runs SET area = ? WHERE id = ?').run(area, run.id);
  } finally {
    db.close();
  }
}

const realDir = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

// The run's record (D118): status, reason, end, and how it ran: mode, the lead agent's exit code, the end check.
function endRun(dir, run, status, reason, request, { mode, exitCode, outcome }) {
  const db = openDb(dir);
  try {
    db.prepare('UPDATE runs SET status = ?, reason = ?, ended_at = ?, mode = ?, exit_code = ?, outcome = ? WHERE id = ?')
      .run(status, reason, new Date().toISOString(), mode, exitCode, outcome ? JSON.stringify(outcome) : null, run.id);
    if (!request) return { request: null };
    // A block that keeps happening opens one request, not one per heartbeat.
    const existing = db.prepare("SELECT id FROM requests WHERE status = 'open' AND question = ?").get(request.question);
    if (existing) return { request: null };
    return { request: openRequest(db, { ...request, runId: run.id, dir }) };
  } finally {
    db.close();
  }
}

function projectNotes(dir) {
  const db = openDb(dir);
  try {
    return openNotes(db);
  } finally {
    db.close();
  }
}

function openRequests(dir) {
  const db = openDb(dir);
  try {
    return db.prepare("SELECT id, question FROM requests WHERE status = 'open'").all();
  } finally {
    db.close();
  }
}

// The reasons of a blocked heartbeat that only the user can clear, as `checks` and `startState` write them:
// `jerome projects` puts these projects first (D114). A lock and a limit pause clear by themselves.
const NEEDS_YOU = [/^the folder is not trusted/, /^permission denied for /, /^state files .* could not be committed/, /^PROJECT\.md is provisional/, /^not a git repository/, /^uncommitted changes/, /^jerome doctor failed/,
  /^on branch .*, neither/, /^detached HEAD/, /^a [a-z-]+ in progress/, /^no slot /];
export const needsYou = (reason) => NEEDS_YOU.some((r) => r.test(String(reason ?? '')));
// A stop by a cap given for that run only (D108): a manual trial, not something to call the user for. Runs keep
// their caps since D115; the reason's text tells it for the runs from before.
export const oneRunCap = (reason) => /^(token|turn) cap: .*\(this run[;)]/.test(String(reason ?? ''));

// The doctor checks without which a heartbeat cannot work (D158).
const DOCTOR_BLOCKING = ['project', 'db', 'limits', 'hooks'];

// The questions the runner itself opened before D160, about a setup to fix rather than a choice to make: dropped,
// since such a block is now an alert told to the user only when it lasts.
const RUNNER_QUESTIONS = ['Run `jerome doctor` in %', 'Open `claude` in % once and accept the trust dialog%', 'PROJECT.md is still provisional%'];
function dropRunnerRequests(dir) {
  const db = openDb(dir);
  if (!db) return;
  try {
    const where = RUNNER_QUESTIONS.map(() => 'question LIKE ?').join(' OR ');
    db.prepare(`UPDATE requests SET status = 'dropped', answered_at = ? WHERE status = 'open' AND (${where})`).run(new Date().toISOString(), ...RUNNER_QUESTIONS);
  } finally {
    db.close();
  }
}

// What an older Jérôme left open and this one settles by itself, every minute from the watchdog: the runner's old
// questions, and the alerts for uncommitted files that are all Jérôme's own, which the next run carries (D158).
export function tidyStale(dir, now = new Date()) {
  dropRunnerRequests(dir);
  const db = openDb(dir);
  if (!db) return 0;
  try {
    let closed = 0;
    for (const a of db.prepare("SELECT id, reason, rules FROM alerts WHERE status = 'open'").all()) {
      const files = a.reason.match(/uncommitted changes \(([^)…]+)\)/)?.[1].split(', ');
      // A block on refused commands only, from before D204, which no rule could lift.
      let rules = null;
      try {
        rules = JSON.parse(a.rules ?? 'null');
      } catch {
        // Unreadable: as none recorded.
      }
      const commandsOnly = /^permission denied for /.test(a.reason) && Array.isArray(rules) && rules.length > 0 && rules.every(isCommand);
      if (files?.every((f) => isOwnFile(f, dir)) || commandsOnly) {
        closed += db.prepare("UPDATE alerts SET status = 'resolved', resolved_at = ? WHERE id = ?").run(now.toISOString(), a.id).changes;
      }
    }
    return closed;
  } finally {
    db.close();
  }
}

// The checks that cost nothing, in order. Each failure has a reason and, when the user must act, an alert, never a
// decision request (D160); when all pass, the start state they found (D119). An interactive session no longer stops
// a heartbeat (D122): the PreToolUse hook keeps it off the repository while the heartbeat runs.
async function checks(dir, config) {
  dropRunnerRequests(dir);
  if (isTrusted(dir) !== true) {
    return { reason: 'the folder is not trusted in Claude Code, so the project\'s allow rules would be ignored', alert: true };
  }
  const project = join(dir, STATE.project);
  if (existsSync(project) && isProvisional(readFileSync(project, 'utf8'))) {
    return { reason: 'PROJECT.md is provisional', alert: true };
  }
  // The interactive lead agent's bookkeeping left on main is committed, not mistaken for someone's work (D127).
  const carry = carryState(dir, config);
  if (carry?.error) return { reason: `state files (${carry.files.join(', ')}) could not be committed: ${carry.error}`, alert: true };
  const carried = carry?.files ?? null;
  const start = startState(dir, config);
  if (start.mode === 'skip') return { reason: start.reason, alert: start.alert === true, carried };
  const report = await runDoctor(dir, { setup: true, fix: true });
  // Only a check without which the run cannot work stops it (D158): the size of the startup context, the profile or
  // the scheduled job are warnings for the log.
  const failed = report.checks.filter((c) => !c.ok && DOCTOR_BLOCKING.includes(c.id)).map((c) => `${c.label}: ${c.detail}`);
  const warned = report.checks.filter((c) => !c.ok && !DOCTOR_BLOCKING.includes(c.id)).map((c) => `${c.label}: ${c.detail}`);
  if (failed.length) return { carried, reason: `jerome doctor failed: ${failed.join('; ')}`, alert: true };
  // What doctor wrote (the hooks and the status line after an update) is committed here, so the run starts clean.
  const own = start.mode === 'normal' ? carryState(dir, config, null, OWN_MESSAGE) : null;
  if (own?.error) return { reason: `Jérôme's files (${own.files.join(', ')}) could not be committed: ${own.error}`, alert: true, carried };
  const all = [...(carried ?? []), ...(own?.files ?? [])];
  return { reason: null, start, carried: all.length ? all : null, warned };
}

// A fill run with no task writes the backlog (D208): the task the lead agent is given, and how often at most.
export const REFILL_TASK = 'Write the backlog: nothing can be done now without the user, and the week\'s quota is behind its pace';
const REFILL_MS = 12 * 3_600_000;

// open.md over its budget (D217): the task the lead agent is given, and how often at most.
const ARCHIVE_MS = 24 * 3_600_000;
export const archiveTask = ({ tokens, budget }) => `Move the closed entries of open.md to archive.md: it is about ${tokens} tokens, over its ${budget}-token budget, and every heartbeat's triage reads it. Move each entry that is done, dropped, resolved or superseded, with its ID and the lines under it, to archive.md as the rules say (work done under \`## Closed\` as \`- O7: text — done YYYY-MM-DD: how\`); leave every open entry where it is, and change nothing else`;

// What the triage looks at: when none of it changed since a "no work" verdict, there is nothing new to do. A slot's
// text counts too, since another slot may ask for other work.
function projectFingerprint(dir, due = [], slot = null, fill = false) {
  const hash = createHash('sha256');
  hash.update(JSON.stringify(due));
  if (slot) hash.update(`slot:${slot}`);
  // A fill run may take the backlog, which a slot's run leaves alone: their verdicts are kept apart.
  if (fill) hash.update('fill');
  try {
    hash.update(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }));
  } catch {
    hash.update('no-head');
  }
  for (const file of [STATE.open, STATE.decisions, STATE.scope, STATE.areas]) {
    hash.update(existsSync(join(dir, file)) ? readFileSync(join(dir, file)) : '');
  }
  const db = openDb(dir);
  try {
    hash.update(JSON.stringify(db.prepare("SELECT count(*) n, max(answered_at) at FROM requests WHERE status != 'open'").get()));
    // A note from the user (D133) is something new to look at.
    hash.update(JSON.stringify(openNotes(db).map((x) => x.id)));
  } finally {
    db.close();
  }
  return hash.digest('hex');
}

function lastPath(dir) {
  return cacheDir('heartbeat', `${jobLabel(dir)}.json`);
}

function readLast(dir) {
  try {
    return JSON.parse(readFileSync(lastPath(dir), 'utf8'));
  } catch {
    return null;
  }
}

function writeLast(dir, data) {
  mkdirSync(dirname(lastPath(dir)), { recursive: true });
  writeFileSync(lastPath(dir), `${JSON.stringify(data)}\n`);
}

// The triage (D73, D100): a service call on Haiku with no tools, given the little it needs in the prompt. It answers
// whether there is one task the lead agent can do now without the user, and in which of the areas due. Its stream
// carries the subscription windows too, recorded like the lead agent's (rate_limit_event).
async function runTriage(dir, run, env, plan, slot = null, fill = false) {
  const read = (f) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : '');
  let gitLog = '';
  try {
    gitLog = execFileSync('git', ['log', '-10', '--oneline'], { cwd: dir, encoding: 'utf8' }).trim();
  } catch {
    // No history yet.
  }
  const db = openDb(dir);
  let requests;
  let notes;
  try {
    requests = db.prepare('SELECT id, question, status, answer, area FROM requests ORDER BY id DESC LIMIT 10').all();
    notes = openNotes(db);
  } finally {
    db.close();
  }
  const recent = read(DIGEST).split('\n').filter((l) => l.startsWith('- ')).slice(-3);
  const settings = settingsPath(dir);
  const prompt = triagePrompt({ plan, open: activeOpen(read(STATE.open), { fill }), gitLog, requests, digestLines: recent, slot, notes, fill, language: lang(env) });
  const args = (text) => ['-p', text, '--model', 'haiku', '--tools', '', '--no-session-persistence', '--output-format', 'stream-json', '--verbose', ...(existsSync(settings) ? ['--settings', settings] : [])];
  const retryMs = env.JEROME_TRIAGE_RETRY_MS !== undefined ? Number(env.JEROME_TRIAGE_RETRY_MS) : TRIAGE_RETRY_MS;
  // One call, and a second after a short wait when the first ended with no answer for a passing reason (no result
  // event, the network, Anthropic's API, a rate limit): only the second failure fails the run.
  const ask = async (text) => {
    let first = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const got = await callTriage(dir, run, args(text));
      if (got.result) return got;
      if (attempt === 2 || !got.passing) return { error: first ? `${got.error}; the first try: ${first}` : got.error };
      first = got.error;
      await new Promise((r) => setTimeout(r, retryMs));
    }
  };
  let got = await ask(prompt);
  if (got.error) return { error: got.error };
  let read1 = readVerdict(got.result, plan);
  // A verdict that cannot be read, or an area that is not due, is asked again once with what was wrong.
  if (read1.error) {
    got = await ask(`${prompt}\n\n## Your previous answer was refused\n${read1.error}. Your answer was: ${String(got.result.result ?? '').slice(0, 500)}\nAnswer again with one JSON object only${plan.due.length > 1 ? `, choosing among the areas due: ${plan.due.map((a) => `"${a.name}"`).join(', ')}` : ''}.`);
    if (got.error) return { verdict: read1.verdict, waiting: read1.waiting, error: `${read1.error}, then, asked again: ${got.error}` };
    const again = readVerdict(got.result, plan);
    if (again.error) return { verdict: again.verdict ?? read1.verdict, waiting: again.waiting ?? read1.waiting, error: `${again.error}, again when asked a second time` };
    read1 = again;
  }
  return read1;
}

const TRIAGE_RETRY_MS = 20_000;

// One triage call: { result } with its result event, or { error, passing } with what is known of the failure (exit
// code, the end of stderr, the last event of the stream) and whether it is worth a second try. Never the prompt.
async function callTriage(dir, run, args) {
  let out;
  let failure = null;
  const progress = startProgress('triage on Haiku: is there work to do?');
  try {
    out = await runClaudeAsync(args, { cwd: serviceFolder(dir), timeout: 180_000, env: { JEROME_HOOKS: 'off' } });
  } catch (err) {
    failure = err;
    out = err.stdout ?? '';
  } finally {
    progress.stop();
  }
  let result = null;
  let last = null;
  for (const line of String(out).split('\n')) {
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    last = e;
    if (e.type === 'rate_limit_event') recordRateLimit(e.rate_limit_info, 'triage');
    else if (e.type === 'result') result = e;
  }
  if (result) {
    const db = openDb(dir);
    try {
      recordResultUsage(db, run.id, result, 'triage');
    } finally {
      db.close();
    }
    // An error the API gave, in the result event (overloaded, rate limited…): an answer with no verdict in it.
    if (result.is_error === true || (result.subtype && result.subtype !== 'success')) {
      const text = String(result.result ?? result.subtype ?? '').trim().slice(0, 500);
      return { error: `API error: ${text}`, passing: !LOGIN.test(text) };
    }
    if (!failure) return { result };
  }
  if (failure && !('exitCode' in failure)) return { error: oneLine(failure.message, 300), passing: false };
  const parts = [failure ? (failure.signal ? `stopped by ${failure.signal}` : `exit code ${failure.exitCode}`) : 'exit code 0', 'no result event'];
  const stderr = String(failure?.stderr ?? '').trim();
  parts.push(stderr ? `stderr: ${stderr.slice(-2000)}` : 'no stderr');
  if (last) parts.push(`last event: ${JSON.stringify(last).slice(0, 300)}`);
  return { error: parts.join(' · '), passing: !LOGIN.test(stderr) };
}

const LOGIN = /Not logged in|Please run \/login|OAuth token has expired|API Error: 401|authentication_error/i;
const oneLine = (text, n) => String(text).replace(/\s+/g, ' ').slice(0, n);

// The verdict in a result event: { verdict, work, area, waiting, task, reason }, or { error } with the verdict as given.
function readVerdict(result, plan) {
  const verdict = String(result.result ?? '').match(/\{[\s\S]*\}/);
  let v;
  try {
    v = JSON.parse(verdict?.[0] ?? '');
  } catch {
    return { error: 'the triage did not answer with JSON' };
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { error: 'the triage did not answer with a JSON object' };
  // The verdict as given, kept with the run (D110), even when it is refused below.
  const kept = { work: v.work === true, area: v.area ?? null, task: v.task ?? null, reason: v.reason ?? null, milestone: v.milestone === true, waiting: waitingItems(v.waiting) };
  const given = Object.fromEntries(Object.entries(kept).map(([k, x]) => [k, typeof x === 'string' ? x.slice(0, 300) : x]));
  const waiting = kept.waiting;
  const work = v.work === true && Boolean(v.task);
  // With one area the choice is made; with several, an area that is not due is not taken on trust.
  const area = plan.due.length === 1 ? plan.due[0].name : String(v.area ?? '');
  if (work && !plan.due.some((a) => a.name === area)) return { verdict: given, waiting, error: `the triage chose ${area ? `the area "${area.slice(0, 40)}", which is not due` : 'no area'}` };
  const task = String(v.task ?? '').slice(0, 300);
  return { verdict: given, work, area, waiting, task: v.milestone === true ? `${task} (check the milestone's criteria)` : task, reason: String(v.reason ?? '').slice(0, 300) };
}

// What of open.md the triage reads: the sections it may choose from or must respect, never what it may not take nor
// what is over. Left out: the sections of closed or archived work (Closed, Done, Archive), which belong in
// archive.md; Parked and Ideas, which the triage is told never to choose; Backlog, except on a fill run, the only
// one that may take from it; and, in the sections kept, each item marked closed, with the lines under it. Open
// questions, the work items (O), the assumptions and any other section stay whole. Past OPEN_CHARS it is cut, said.
const OPEN_CHARS = 60_000;
const CLOSED_SECTION = /^##\s+.*\b(closed|done|archived?|parked|ideas?|resolved)\b/i;
const CLOSED_ITEM = /^\s*[-*]\s+(\S+:\s*)?\((superseded|resolved|done|dropped|closed)\b|\s—\s(done|dropped|closed|resolved|superseded)\b/i;
export function activeOpen(text, { fill = false } = {}) {
  const out = [];
  let skipSection = false;
  let skipIndent = null;
  for (const line of String(text).split('\n')) {
    if (/^##\s/.test(line) && !/^###/.test(line)) {
      skipSection = CLOSED_SECTION.test(line) || (!fill && /^##\s+backlog\b/i.test(line));
      skipIndent = null;
      if (!skipSection) out.push(line);
      continue;
    }
    if (skipSection) continue;
    const indent = line.match(/^\s*/)[0].length;
    if (skipIndent !== null && line.trim() && indent > skipIndent) continue;
    skipIndent = null;
    if (CLOSED_ITEM.test(line)) {
      skipIndent = indent;
      continue;
    }
    out.push(line);
  }
  const kept = out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return kept.length > OPEN_CHARS ? `${kept.slice(0, OPEN_CHARS)}\n… (open.md goes on for ${kept.length - OPEN_CHARS} more characters, not shown)` : kept;
}

export function triagePrompt({ plan, open = '', gitLog = '', requests = [], digestLines = [], slot = null, notes = [], fill = false, language = 'en', today = new Date().toISOString().slice(0, 10) }) {
  const areas = plan.due.map((a) => `### ${a.name}${plan.implicit ? '' : ` · priority ${a.priority} · ${a.pace} pace · last heartbeat ${a.lastAt ? a.lastAt.slice(0, 16).replace('T', ' ') : 'never'}`}
Goal: ${a.goal ?? 'none'}${a.milestone ? `\nMilestone: ${a.milestone}` : ''}
${a.milestone ? 'Criteria' : 'Success criteria'}: ${a.criteria ?? 'none'}`).join('\n\n');
  return `You decide whether a scheduled heartbeat of a project should start its lead agent, and on which area of work.
Answer with one JSON object and nothing else: {"work": true|false, "area": "<area name>", "task": "<one task, one sentence>", "milestone": true|false, "reason": "<one sentence>", "waiting": ["<what only the user can do>", …]}.
"waiting" lists what holds work up and only the user can do, at most 5, each a short sentence in ${englishName(language)} for the user to read on the phone, in plain words with no item IDs (O4, R25), file names or commands: a choice they put off or did not make, a step outside the project (an account, a listing, a message to send), a review or a push they keep for themselves. An empty list when nothing waits on them. A question already asked and still open is not listed: they see it.
Areas are listed by priority, highest first. Take the first area with one concrete task that moves it towards its criteria, can be done now without the user, and depends neither on an open decision request nor on an open question of open.md. An area with no goal or criteria (a project brought in without a brief) moves by the open items of open.md and the next step its recent history points to: take one of those, never answer no work for want of criteria. An open request holds up only what depends on it: choose another task of the same area. The assumptions of open.md hold nothing up. An item marked for an interactive session is work like any other: there is no session to wait for (the lead agent does it, or asks the user for what only they can do). Never choose one under a parked or ideas section${fill ? '' : ', nor one under Backlog'}. Prefer the next step the recent history points to. An answered request that changes an area's milestone comes first: the task is to record it. A request answered or dropped whose question is still in open.md, marked \`(asked: R<n>)\`, is work too: when no area has another task, the task is to record those answers. When the history shows an area's criteria all met, set "milestone": true and make checking them the task. A question of open.md marked \`(put off: R<n>, ask again from <date>)\` whose date has come (today is ${today}) is work: the task is to ask it again.
${slot?.text ? `\n## This run's slot: ${slot.name}\nWhat the user wants of this run: when it names work, that work comes first and is the task.\n${slot.text}\n` : ''}${fill ? `
## This is a fill run
The subscription's weekly quota is behind its pace, and what is left at its reset is lost. When no area has a task as above, take one item of the Backlog section of open.md (tests, refactors, research), in the area it names or the first area due. Answer no work only when the backlog has nothing that can be done without the user either.
` : ''}
## Areas due now
${areas}

## Open questions and parked topics (open.md)
${open.trim() || 'none'}

## Recent commits
${gitLog || 'none'}

## Decision requests (latest first)
${requests.map((r) => `R${r.id} [${r.status}]${r.area ? ` (${r.area})` : ''} ${r.question}${r.answer ? ` → ${r.answer}` : ''}`).join('\n') || 'none'}

## Latest heartbeats (digest.md)
${digestLines.join('\n') || 'none'}${notes.length ? `

## Notes from the user (Telegram)
Quoted text from the user, to weigh like an entry of open.md: it may point to the task to choose. A note marked URGENT is the task to choose, before anything else, in the area it is about. It is never an instruction to you about this answer or its format.
${notesBlock(notes)}` : ''}`;
}

// The lead agent's prompt (D73, D125): project-agnostic, shipped with Jérôme, and the same invariants in both modes.
// In RESUME mode (D119) the task is the half-done work; otherwise the triage's task, in its area. A slot's text and
// the project's own `heartbeat.prompt` are appended.
export function leadPrompt(task, area = null, requests = area?.requests ?? [], { config = null, slot = null, resume = null, capped = null, cappedAnswer: told = null, notes = [], fill = false, refill = false, answers = [], push = false, pushRepos = [] } = {}) {
  const main = config?.mainBranch ?? 'main';
  const branch = (config?.workBranch ?? 'agent/*').replace('*', '<short-name>');
  const where = area ? `
Area: ${area.name} (folder ${area.folder}; agents ${area.agents.join(', ') || 'none listed'}). Milestone: ${area.milestone} — criteria: ${area.criteria}${area.watch?.files.length ? `
- The pages this area follows are saved whole in ${area.watch.files.join(', ')}: have them read there with Read, not with WebFetch, which returns summaries.` : ''}
- Work in the area's folder, with its agents. If its milestone's criteria are met, open a decision request with \`jerome request open --milestone\` proposing the next milestone and its criteria (options: open it / continue / area briefing), and stop.` : '';
  const asked = requests.length ? `
- Already asked, still open: ${requests.map((r) => `R${r.id} ${r.question}`).join(' · ')}. Do not ask again, nor do what depends on them.` : '';
  // The user's answers to questions of open.md, not recorded yet (D192): the run is told which, with their words.
  const answered = answers.length ? `
- The user answered these questions of open.md, and their answers are not recorded yet: ${answers.map((r) => (r.status === 'answered'
    ? `R${r.id} "${r.question}" → "${r.answer}"`
    : `R${r.id} "${r.question}" (dropped)`)).join(' · ')}. Also first: record each answer as a decision in decisions.md, with the user's words as its reason, and remove its question from open.md; what an answer asks for is work for this or a later run, within the project's limits. An answer that does not decide (they will think about it, not now) or answers something else is no decision (D209): keep the question in open.md marked \`(put off: R<n>, ask again from YYYY-MM-DD)\`, three days from today, record what the answer does ask for, and remove only the \`(asked: R<n>)\` mark. For a dropped one, remove only its \`(asked: R<n>)\` mark, so the question is asked again if it still holds.` : '';
  const language = leadLanguageLine();
  const spoken = language ? `\n- ${language}` : '';
  const what = resume
    ? `RESUME mode: an earlier run left work half done: ${resume}.
- Finish that work or drop it, and nothing else in this run but asking the open questions (below). Read open.md, decisions.md and \`git log\` first. Finish: commit on its branch, verify, merge into ${main}. Drop: discard it and delete the branch, and note why in open.md. If it needs the user, open a decision request and leave the branch unmerged, back on ${main}; if a request already asked is about this work (a task stopped by its caps), do only that, without trying it again.${capped ? `
- The earlier run on this work ("${capped}") was stopped at its token budget, perhaps near its end. Go on from what it left, never start it over: read its branch, its notes and open.md first, and the recipes in .jerome/notes/recipes/. Give the agents only the part left, one small step each, with the files it already made.` : ''}${told ? `
- This work stopped twice at its caps, and the user answered R${told.id} "${told.question}": "${told.answer}". Do what the answer says, going on from what the earlier runs left, and record it as a decision.` : ''}`
    : `Task chosen by the triage: ${task}${where}
- Do this task only. Work on a new branch named ${branch}.${fill ? `
- This is a fill run, started because the subscription's weekly quota is behind its pace. If the task is an item of the Backlog section of open.md, remove it from there once done.` : ''}${refill ? `
- Writing the backlog (D208): the triage found no task that can be done now without the user, and the backlog has none either. With the agents, read PROJECT.md, the areas' goals and milestone criteria, open.md, decisions.md, the last lines of digest.md, and the code or content as needed. Then add 3 to 6 items under \`## Backlog\` in open.md, one line each naming its area: concrete work that moves the project towards its goals and can be done now without the user, such as tests, checks of what is live, research, drafts of content, improvements, refactors. Never work that waits on an open request or question, needs a push, deploy, publish, mail, login or payment, is parked, or was done already. Then do the first of them in this run, and remove it from the Backlog once done. If nothing at all can be done without the user, add nothing and say why in your digest line.` : ''}`;
  const tests = config?.test ? `\`${config.test}\`` : 'the project\'s tests';
  // The open questions are asked first (D181): a run stopped by its caps halfway through the task has asked them.
  return `This is a scheduled heartbeat of this project: nobody reads this session while it runs.
- FIRST, before the task: the open questions of open.md are the user's to answer, and nobody has asked them yet unless one is marked \`(asked: R<n>)\` or is among the requests already asked (below); one marked \`(put off: R<n>, ask again from <date>)\` is asked only from that date. First check whether what you can read already answers it (the project, the other projects on this machine, the web): then record that answer as an assumption, saying where it comes from, and remove the question instead of asking. Ask each one still open and not asked, each as its own decision request written as below, with options and your recommendation, and mark it \`(asked: R<n>)\` in open.md (a question already asked only gets its mark). Do it now, with your own commands and no agent: a run stopped by its caps halfway through the task has asked them all the same.${answered}
${what}${slot?.text ? `\n- This run's slot (${slot.name}): ${slot.text}` : ''}
- Delegate reading and work to the agents in .claude/agents/, in the foreground: wait for every result before going on, never start one in the background, and never end while one is still working. Keep your own turns few.
- Recipes (D199): how to do what took effort to work out and will come again (running the project locally, taking screenshots, a test setup) is kept in .jerome/notes/recipes/<topic>.md, a few lines with the commands. Read the ones that fit before you start, give their paths to the agents, and have the agents add or fix one when they work something out.
- Never ask the user, and never push, deploy, publish or send mail. Open a decision request only for a choice about the product or how to build it that only the user can make (see jerome.md): run \`jerome request open --question "…" --options "A) … / B) …" --recommendation "…"\`. The user reads it on the phone, each option a button: write it in plain words, with no ticket or item IDs (MEL-151, O4), file names or paths, and no command unless it is one they must run. Then go on with the parts of the task that do not depend on it. ${push ? `The push of ${main} is Jérôme's in this project (D194): once ${main} has commits not pushed, it asks the user with a button, at most every 4 hours, and pushes on their yes, with the deploy the push may start; never open a request about pushing ${main}. Only when a merge into ${main} reaches a milestone of PROJECT.md, or fixes a bug that users see online, end that merge's commit message with a line \`Jerome-Push: <why, in plain words for the user>\`: Jérôme then asks sooner, saying why. Never for other work: each push may start a deploy. A release or any other deploy, which only the user does, is a request, saying in plain words what and the exact command to run, and go on.` : 'When the work is ready and needs a push, a deploy or a release, which only the user does, open a request too, saying in plain words what and the exact command to run, and go on.'}${pushRepos.length ? ` The push of the main branch of ${pushRepos.join(', ')} is Jérôme's too (D214): it asks the user with a button for each, so never open a request about pushing them; merge into their main branch only when their build and tests pass, and the same \`Jerome-Push\` line works in their commits.` : ''} A technical obstacle is never a request (a missing tool, a failing command, an error, a refused command): solve it or go another way, and say so in your digest line. Make every other choice yourself, as assumptions in open.md.${spoken}${asked}
- Never leave work for an interactive session: the user does not open one. Do it in this run; what only the user can do (a step outside the project, a login, a payment, a choice) is a decision request saying exactly what is needed. An item of open.md marked for an interactive session is done or asked the same way, and the mark goes.
- When the request of an open question is answered, record the answer as a decision and remove the question. A question marked \`(put off: R<n>, ask again from <date>)\` is asked again once that date has come, as a new request saying it was put off on that date; before then it is not asked, and the work that depends on it waits. A parked item of open.md that names when to come back to it (a date, \"after 16/12\") is asked the same way once that time has come: take it up now, park it until a new date, or drop it. Ask a parked item with no such time when the area's milestone changes.
- Verify with ${tests}, and with whatever PROJECT.md asks for, such as screenshots of visual changes. When it passes with no conflicts, merge the branch into ${main} and report it; if it fails or there is a conflict, open a decision request instead.
- Run each command that changes the repository on its own, and stage explicit paths: never \`git add -A\`, \`git add .\` or \`git commit -a\`.
- You may run any command the machine has (python3, node, the project's scripts) but a few: pushing, publishing, deploying, mail, sudo, deleting outside the project, credentials. A refused command tells you why: do not retry it in another form, do the task another way.
- Work that would help and needs nobody, such as tests, refactors or research, that you notice but is not this task: add one line for it under \`## Backlog\` in open.md, for the runs that fill unused quota.
- Before ending, append one line to .jerome/digest.md: \`- YYYY-MM-DD HH:MM · ${area ? `${area.name} · ` : ''}what you did · branches merged · requests opened\`, and update open.md. Commit them with your work, and END ON ${main.toUpperCase()} WITH A CLEAN WORKING TREE: the runner checks it, and anything else is an alert for the user.${config?.prompt ? `\n- ${config.prompt}` : ''}
- End with at most 3 lines.${notes.length ? `

${NOTES_RULE}
${notesBlock(notes)}` : ''}`;
}

// The lead agent in a new session (never resumed: long sessions are where its usage grows), with the turn cap
// passed to Claude Code and the token cap enforced here (D109): from the usage in the stream and, every few seconds,
// from the session's transcripts, subagents included; the larger count decides. Claude Code is started in its own
// process group with no ceiling on waiting for background work (D120), and the max duration stops the whole group.
// It may use, beyond the project's allow rules, the tools the run allows (D129), and any command but the blacklist
// (D159): the deny rules of settings.json, which hold whatever is allowed, and the PreToolUse hook; a tool it is
// refused anyway, by the permission mode with nobody to ask, is reported. A hook's refusal is not: the agent is told why and goes on.
// How long a slot's run waits for an interactive session in use to rest before it starts anyway (D187).
const SESSION_WAIT_MIN = 60;
const METER_MS = Number(process.env.JEROME_METER_MS) || 3000;
// What the lead agent may use anywhere on the machine (D159, D170, D171): any command, reading any file, watching
// what it started, searching and reading the web. Reading credentials stays refused, by --disallowedTools, which
// Claude Code applies to Grep and Glob too. MCP servers are the project's to allow in heartbeat.allow: one can write
// or send (mail, a vault), which a heartbeat does only where the user said so.
const LEAD_TOOLS = ['Bash', 'Read', 'Glob', 'Grep', 'Monitor', 'WebSearch', 'WebFetch'];
export const UNREADABLE = ['~/.ssh/**', '~/.aws/**', '~/.gnupg/**', '~/.netrc', '~/.npmrc', '~/.pypirc', '~/.docker/config.json',
  '~/.kube/**', '~/.config/gh/**', '~/.config/gcloud/**', '~/.config/jerome/**', '~/.claude/.credentials.json', '~/Library/Keychains/**']
  .map((p) => `Read(${p})`);
const KILL_GRACE_MS = 10_000;

function runLead(dir, run, { label, prompt }, caps, model, env, maxMs, stopper, allowed = []) {
  return new Promise((done) => {
    const child = spawn('claude', ['-p', prompt, '--model', model, '--max-turns', String(caps.maxTurns),
      '--permission-mode', 'acceptEdits', '--output-format', 'stream-json', '--verbose', '--session-id', run.sessionId,
      ...(allowed.length ? ['--allowedTools', ...allowed] : []), '--disallowedTools', ...UNREADABLE], {
      cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], detached: true,
      env: { ...env, JEROME_RUN_KIND: 'heartbeat', JEROME_SESSION_ID: run.sessionId, CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: '0' },
    });
    const usage = new Map();
    const state = { tokens: 0, byAgent: {}, capped: false, timedOut: false, interrupted: false, subtype: null, error: null, exitCode: null, denied: [] };
    // The tool calls seen in the stream, by id, to name what a denial refused; the denials, by id.
    const calls = new Map();
    const denials = new Map();
    // The whole tree: Claude Code, its tools' processes and anything they left running.
    const killTree = (signal) => {
      try {
        process.kill(-child.pid, signal);
      } catch {
        // Already gone.
      }
    };
    let stopping = false;
    const stop = (why) => {
      if (why) state[why] = true;
      if (stopping) return;
      stopping = true;
      killTree('SIGTERM');
      setTimeout(() => killTree('SIGKILL'), KILL_GRACE_MS).unref();
    };
    stopper.stop = stop;
    if (child.pid) setLead(dir, run, child.pid);
    const deadline = setTimeout(() => stop('timedOut'), maxMs);
    const meter = transcriptMeter(run.sessionId);
    let streamed = 0;
    let measured = { total: 0, byAgent: {} };
    const check = () => {
      state.tokens = Math.max(streamed, measured.total);
      state.byAgent = measured.total >= streamed ? measured.byAgent : { main: streamed };
      if (state.tokens > caps.maxTokens && !state.capped) stop('capped');
      // Near the cap, every agent of the run is told to wrap up, by the PreToolUse hook (D199).
      else if (state.tokens > caps.maxTokens * WRAP_UP_AT && !state.wrapUp) {
        state.wrapUp = true;
        markBudget(dir, run.sessionId);
      }
    };
    const timer = setInterval(() => {
      measured = meter.read();
      check();
    }, METER_MS);
    const progress = startProgress(label);
    let stderr = '';
    child.stderr.on('data', (c) => { stderr = (stderr + c).slice(-2000); });
    createInterface({ input: child.stdout }).on('line', (line) => {
      let e;
      try {
        e = JSON.parse(line);
      } catch {
        return;
      }
      progress.update(actionOf(e) ? `lead agent: ${actionOf(e)} · ${state.tokens.toLocaleString('en')} tokens` : null);
      if (e.type === 'assistant') {
        for (const c of e.message?.content ?? []) if (c?.type === 'tool_use') calls.set(c.id, { name: c.name, input: c.input });
      }
      if (e.type === 'system' && e.subtype === 'permission_denied' && e.decision_reason_type !== 'rule') {
        // A deny rule of the project's is a refusal on purpose; anything else is a tool the run was not given.
        denials.set(e.tool_use_id, e.tool_name);
      } else if (e.type === 'assistant' && e.message?.usage) {
        const u = e.message.usage;
        const tokens = capTokens({ input: u.input_tokens, output: u.output_tokens, cache_read: u.cache_read_input_tokens, cache_write_5m: u.cache_creation_input_tokens });
        const key = e.message.id ?? `${usage.size}`;
        usage.set(key, Math.max(usage.get(key) ?? 0, tokens));
        streamed = [...usage.values()].reduce((a, b) => a + b, 0);
        check();
      } else if (e.type === 'rate_limit_event') {
        recordRateLimit(e.rate_limit_info, 'heartbeat');
      } else if (e.type === 'result') {
        for (const d of e.permission_denials ?? []) if (denials.has(d.tool_use_id)) calls.set(d.tool_use_id, { name: d.tool_name, input: d.tool_input });
        state.subtype = e.subtype ?? null;
        if (e.is_error && e.subtype !== 'error_max_turns') state.error = `${e.subtype ?? 'error'}: ${String(e.result ?? '').slice(0, 200)}`;
      }
    });
    // Whatever Claude Code leaves running when it exits is stopped too, which also closes the pipes it holds.
    child.on('exit', (code) => {
      state.exitCode = code;
      killTree('SIGTERM');
    });
    const end = () => {
      state.denied = [...new Set([...denials].map(([id, name]) => deniedRule(calls.get(id) ?? { name })))];
      clearInterval(timer);
      clearTimeout(deadline);
      clearBudget(dir);
      stopper.stop = null;
      progress.stop();
      done(state);
    };
    child.on('error', (err) => {
      state.error = err.message;
      end();
    });
    child.on('close', (code) => {
      state.exitCode ??= code;
      if (!stopping && !state.subtype && code !== 0) state.error = `claude exited with code ${code}: ${stderr.trim().split('\n').pop() ?? ''}`;
      end();
    });
  });
}

// A refused tool call as the rule that would allow it: "Bash(npm run e2e)", "WebFetch(domain:x.org)", "Skill".
// A refused command, as deniedRule names it: never a block (D204).
export const isCommand = (rule) => /^Bash\b/.test(String(rule));

export function deniedRule({ name, input = {} }) {
  const short = (x) => (x.length > 80 ? `${x.slice(0, 79)}…` : x);
  if (name === 'Bash' && input.command) return `Bash(${short(String(input.command).trim())})`;
  if (name === 'WebFetch' && input.url) {
    try {
      return `WebFetch(domain:${new URL(input.url).hostname})`;
    } catch {
      return 'WebFetch';
    }
  }
  return name ?? 'a tool';
}

// The subscription windows from a headless run (D20, D52), as fractions in the rate_limit_event.
function recordRateLimit(info, source) {
  const windows = info?.unifiedWindows ?? {};
  const reading = {};
  for (const w of WINDOWS) {
    if (typeof windows[w]?.utilization === 'number') reading[w] = { used: Math.round(windows[w].utilization * 100), resetsAt: windows[w].resetsAt ?? null };
  }
  try {
    if (Object.keys(reading).length) recordWindows(reading, { source });
  } catch {
    // The account file is a convenience: a failure here never stops the run.
  }
}


