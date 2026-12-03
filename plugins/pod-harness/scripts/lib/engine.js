'use strict';
// The stage machine. "next" does every step a script can do alone and returns the first thing only the main
// session can do: dispatch agents, run the tests, ask a checkpoint, fix something, or stop.
const fs = require('node:fs');
const path = require('node:path');
const { ConfigError } = require('./configfile.js');
const { writeFileAtomic } = require('./store.js');
const tasks = require('./taskstore.js');
const { readWorkOrder, validateWorkOrder, withKeys, waves, readContext } = require('./workorder.js');
const { parseReport, lineLimit, joinStageReport, stagePoints, unique } = require('./report.js');
const { branchName, prepareRepo, measureRepo, fingerprintRepo, judgeTrivial } = require('./gitwork.js');
const { isRunning } = require('./testrun.js');
const { renderBrief, writeBrief, leftOpen } = require('./brief.js');
const { CHOICES, decide, question } = require('./checkpoint.js');

const STAGE_NUMBER = { understand: 1, build: 4, test: 5, review: 6, close: 8 }; // the design's numbers
const RANK = ['trivial', 'S', 'M', 'L'];
// How often a loop may repeat before the developer is asked.
const LIMITS = { redo: 2, test: 2, review: 2, reroute: 1 };
// Who runs again when the developer answers a stage that could not go on.
const AGAIN = { understand: 'The Orchestrator plans', build: 'Build runs', test: 'The tests run', review: 'The Reviewer reads' };
// "Verdict: approve." at the start of a summary line, in the forms a model writes it. Only a verdict that ends
// there is cut: "Verdict: changes needed in the test" stays whole.
const VERDICT_LINE = /^\s*(?:[-*]\s+)?\**\s*verdict\s*:[\s*]*(?:approve[ds]?|changes?)\**(?:\.|$)[\s*]*/i;
// An Agent call can return before its agent has finished. For this long after a dispatch, a missing report
// means "still working", not "left no report": it costs no retry.
const GRACE_MS = 30 * 1000;
const STILL_WORKING = 'The agents are still working. Run next again when every agent of the wave has finished.';
const MODE_NOTE = 'The permission mode could not be read, so every checkpoint is asked. To ask nothing for this task, say so.';
const NOT_DONE = 'Not done by the harness in this version: commit, push, pull request, tracker update.';
// What the recorded mode means for the task, in the app's own names. Said once, at the first step that can
// read it. A mode that cannot be read has its own note, at the first question.
const NOTHING_ASKED = 'Nothing is asked. A task that needs you waits as blocked.';
const MODE_LINE = {
  default: 'Mode: Manual. Every checkpoint your pod uses is asked.',
  acceptEdits: 'Mode: Accept edits. Every checkpoint your pod uses is asked.',
  auto: 'Mode: Auto. A checkpoint is asked only when there is something to decide.',
  bypassPermissions: `Mode: Bypass permissions. ${NOTHING_ASKED}`,
  dontAsk: `Mode: Don't ask. ${NOTHING_ASKED}`,
};

const title = (stage) => stage.charAt(0).toUpperCase() + stage.slice(1);
const say = (stage, text) => `Stage ${STAGE_NUMBER[stage]} of 8, ${title(stage)}: ${text}`;
const model = (c, key) => ((c.config.teams || {}).models || {})[key] || 'sonnet';
const repoOf = (c, id) => (c.config.repos || []).find((r) => r.id === id) || { id, name: id };
const day = (c) => c.now().toISOString().slice(0, 10);
const goTo = (c, stage, step) => { c.state.stage = stage; c.state.step = step; };
const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
// What the developer decided at a question. Never emptied. A task started before 0.2.2 has no list.
const decisions = (state) => state.decisions || [];

const stillWorking = (c) => Boolean(c.state.dispatched) && c.now() - new Date(c.state.dispatched) < GRACE_MS;
const working = (c) => ({ action: { type: 'wait', message: STILL_WORKING }, say: say(c.state.stage, 'the agents are still working.') });

// The mode the hook recorded for this session. A record left by another session says nothing about this one.
function recordedMode(c) {
  const mode = tasks.readMode(c.dir);
  if (!mode || (c.session && mode.session && mode.session !== c.session)) return null;
  return mode.value;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new ConfigError('missing-file', `${file} is missing or cannot be read. It is written by the harness.`);
  }
}

function readReport(file) {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch { /* the agent wrote no report */ }
  return text.trim() === '' ? null : parseReport(text);
}

const stageReportFile = (c, stage) => tasks.stageFile(c.dir, stage, 'stage-report', c.state.round[stage], 'md');
// A file's place inside the task folder, as a developer reads it: review/stage-report.md.
const inTask = (c, file) => path.relative(c.dir, file).split(path.sep).join('/');

function affects(c, repoIds) {
  const repos = repoIds.map((id) => { const r = c.state.repos[id]; return `${repoOf(c, id).name}${r ? `, branch ${r.branch}` : ''}`; });
  return [...(c.state.item ? [`item ${c.state.item}`] : []), ...repos];
}

// After Build comes Test, then Review, then Close. A stage the pod switched off is left out.
function stageAfter(c, from) {
  const stages = c.config.stages || {};
  if (from === 'build' && stages.test !== false) return { stage: 'test', step: 'ready' };
  if (stages.review !== false) return { stage: 'review', step: 'ready' };
  return { stage: 'close', step: 'ready' };
}

function endLines(c) {
  const { state } = c;
  const repos = Object.entries(state.repos).map(([id, r]) => `${repoOf(c, id).name}: ${repoOf(c, id).path}, branch ${r.branch}, uncommitted.`);
  const files = ['understand', 'build', 'test', 'review'].filter((s) => state.round[s] > 0).map((s) => stageReportFile(c, s));
  // A task that stopped in Understand may have no stage report yet: the Orchestrator's own report says why.
  if (state.status === 'blocked' && state.stage === 'understand') files.push(tasks.stageFile(c.dir, 'understand', 'orchestrator', state.round.understand, 'md'));
  const reports = files.filter((f) => fs.existsSync(f)).map((f) => `Report: ${f}`);
  if (state.status === 'blocked') {
    // What the task waits for is said here: the developer answers without opening a file.
    const asking = state.asking || {};
    const waits = [...(asking.questions || []).slice(0, 5).map((q) => `It needs your answer: ${q}`), ...(asking.file ? [`The question: ${asking.file}`] : []),
      // Which answers it takes, so the developer's words can pick one where no question may be asked.
      ...offered(state.asking).map((x) => `${x.choice === 'continue' ? 'Continue' : 'A change'}: ${x.description}`)];
    return [`Task ${state.id} is blocked: ${state.blocked}`, `It stopped in ${title(state.stage)}.`, ...waits, ...repos, ...reports,
      `To go on, say what should happen: /pod-harness:resume ${state.id}.`, NOT_DONE];
  }
  const ran = ['understand', 'build', 'test', 'review'].filter((s) => state.round[s] > 0).map((s) => `${title(s)} ${state.round[s]} ${state.round[s] === 1 ? 'round' : 'rounds'}`);
  const open = unique(decisions(state).filter((d) => d.kind !== 'answer' && d.stage === 'build').flatMap((d) => d.questions));
  // A check the Tester could not run here is named again: where no review checkpoint was asked, as under Bypass
  // permissions, these lines are the only place a person is told.
  const lines = [`Task ${state.id} is done. Size ${state.size}, ${state.path} path.`, `Stages: ${ran.join(', ')}.`, ...repos, ...reports, ...open.map((q) => `Left open in Build: ${q}`), ...(state.not_run || [])];
  if (state.round.review > 0) {
    const review = readReport(tasks.stageFile(c.dir, 'review', 'reviewer', state.round.review, 'md'));
    const left = review ? [...review.questions.map((q) => `Left open at the review: ${q}`), ...review.notes.map((n) => `Note from the review: ${n}`)] : [];
    lines.push(...(left.length ? left : ['The last review left nothing open.']));
  }
  return [...lines, NOT_DONE];
}

// The answers a waiting task takes, each with what it does, in the order the question offers them. "Stop here"
// is not one: the task is already stopped. A task with no kept question takes none.
function offered(asking) {
  if (!asking || !asking.ask || !Array.isArray(asking.ask.options)) return [];
  return (asking.choices || CHOICES).map((choice, i) => ({ choice, ...asking.ask.options[i] })).filter((x) => x.choice !== 'stop' && x.label);
}

const ended = (c) => {
  const choices = c.state.status === 'blocked' ? offered(c.state.asking) : [];
  return { action: { type: 'end', status: c.state.status, lines: endLines(c), ...(choices.length ? { choices } : {}) }, say: `Task ${c.state.id} is ${c.state.status}.` };
};
const fix = (problems) => ({ action: { type: 'fix', problems }, say: 'Something needs fixing before the task can go on.' });

const askAction = (asking) => ({ type: 'ask', checkpoint: asking.checkpoint, ...asking.ask, file: asking.file });

// Nothing may be asked (Bypass permissions, Don't ask, or quiet), and the task cannot go on by itself: it waits
// as blocked with its question kept. "next" asks it once the mode allows, and "answer" takes it in any mode.
// The session stays registered: the hook must go on recording the mode, or the question would never be asked
// in the session that parked it.
function park(c, reason, asking) {
  const { state } = c;
  state.status = 'blocked';
  state.blocked = reason;
  state.asking = { ...asking, parked: true };
  state.step = 'asking';
  tasks.appendTaskNote(c.dir, `- ${day(c)} Waiting for you in ${title(state.stage)}: ${reason}`);
  return ended(c);
}

// Writes the stage report, adds the line to task.md and the summary the main session shows.
// questions and notes: what the stage itself adds to those of its agents.
function stageReport(c, stage, entries, facts, questions, notes, next) {
  const round = c.state.round[stage];
  const file = stageReportFile(c, stage);
  writeFileAtomic(file, joinStageReport({ id: c.state.id, stage, round, entries, facts, questions, notes, next }));
  tasks.appendTaskNote(c.dir, `- ${day(c)} ${title(stage)}, round ${round}: ${facts[0]} Report: ${path.relative(c.dir, file)}`);
  c.show.push({ stage, round, report: file, lines: facts });
  return { file, ...stagePoints(entries, questions, notes) };
}

function dispatch(c, stage, wavesOfEntries) {
  const round = c.state.round[stage];
  c.state.dispatched = c.now().toISOString();
  return {
    type: 'dispatch', stage,
    waves: wavesOfEntries.map((wave) => wave.map((e) => ({
      key: e.key, agent: `pod-harness:${e.agent}`, model: e.model, ...(e.effort ? { effort: e.effort } : {}),
      prompt: `Read your brief at ${tasks.stageFile(c.dir, stage, e.key, round, 'brief.md')} and do what it says.`,
    }))),
  };
}

// Reads the reports of the agents of a stage. An agent that left none is dispatched again, at most twice.
function collect(c, stage, entries) {
  const round = c.state.round[stage];
  const items = entries.map((e) => {
    const file = tasks.stageFile(c.dir, stage, e.key, round, 'md');
    return { ...e, path: file, limit: lineLimit(c.config, e.model), report: readReport(file) };
  });
  const missing = items.filter((i) => !i.report);
  if (missing.length === 0) {
    c.state.redo = 0;
    return { items };
  }
  if (stillWorking(c)) return working(c);
  const names = missing.map((i) => i.key).join(', ');
  if (c.state.redo >= LIMITS.redo) {
    return needsYou(c, `${names} wrote no report in three runs.`, { headline: 'an agent left no report', change: { stage, step: 'ready', reset: [] } });
  }
  c.state.redo += 1;
  return { action: dispatch(c, stage, waves(missing)), say: say(stage, `${names} left no report. Running again.`) };
}

// Moves the task to the stage an answer leads to. bump raises a return counter. reset starts counters over:
// the developer's answer gives the loop a fresh set of rounds.
function proceed(c, target) {
  if (target.bump) c.state.returns[target.bump] += 1;
  if (target.reset) {
    for (const key of target.reset) c.state.returns[key] = 0;
    c.state.redo = 0;
  }
  if (target.fix) c.state.fix = target.fix;
  c.state.asking = null;
  goTo(c, target.stage, target.step);
  return null;
}

// Raises a checkpoint. Whether it is asked follows the permission mode. One that is not asked is logged, and
// the task goes on as "Continue" would. "Needs you" has no such default: not asked, the task is parked.
// then: where "Continue" leads, absent when it is not offered. change: where "Continue with a change" leads.
// open: the questions a Continue leaves open, when that is not all of what is shown.
function raise(c, { checkpoint, headline, ask, detail, report, affected, next, questions, open, notes = [], then, change, again }) {
  const { state } = c;
  const value = recordedMode(c);
  const decision = decide({ checkpoint, approvals: c.config.approvals, mode: value, quiet: state.quiet, size: state.size, questions: questions.length });
  state.asked.push(`${checkpoint}:${state.stage}:${state.round[state.stage]}`);
  const entry = { at: c.now().toISOString(), checkpoint, mode: value, outcome: decision.ask ? 'asked' : 'skipped', reason: decision.reason };
  const goesOn = Boolean(then) && checkpoint !== 'needs_you';
  if (!decision.ask && goesOn) {
    tasks.logApproval(c.dir, entry);
    return proceed(c, then);
  }
  const choices = CHOICES.filter((choice) => choice !== 'continue' || then);
  const asked = question({
    checkpoint, id: state.id, headline, ask, detail, next, questions, notes: notes.length, choices, again,
    // What the developer passed over since their last answer is put before them at every question.
    left: leftOpen(state).open,
    // The task's own item says nothing new beside the task id.
    affects: affected.filter((a) => a !== `item ${state.id}`), report: report ? inTask(c, report) : undefined,
  });
  const file = tasks.stageFile(c.dir, state.stage, 'checkpoint', state.round[state.stage], 'md');
  writeFileAtomic(file, asked.summary + '\n');
  const asking = { checkpoint, reason: decision.reason, then, change, choices, ask: asked, file, questions, ...(open ? { open } : {}) };
  if (!decision.ask) {
    tasks.logApproval(c.dir, entry);
    return park(c, detail, asking);
  }
  if (value === null && !tasks.readApprovals(c.dir).some((e) => e.mode === null && e.outcome === 'asked')) c.note = MODE_NOTE;
  tasks.logApproval(c.dir, entry);
  state.asking = asking;
  state.step = 'asking';
  return { action: askAction(asking), say: `Checkpoint: ${asked.header}.` };
}

// The task cannot go on by itself. reason: one sentence on why. then: given only when going on without an
// answer makes sense, with next saying what that does.
function needsYou(c, reason, { headline, questions = [], open, notes = [], report, then, next, change }) {
  return raise(c, {
    checkpoint: 'needs_you', headline, ask: 'What should happen?', detail: reason, report, affected: affects(c, Object.keys(c.state.repos)),
    next: next || 'Nothing runs until you answer.', questions, open, notes, then, change, again: AGAIN[change.stage],
  });
}

// The Orchestrator may ask one thing in its work order and again, in other words, in its report. When the work
// order holds questions, its list is the one the checkpoint shows.
const shown = (ordered, report, asks = ordered) => (ordered.length ? unique(asks) : report.questions);

const briefContext = (c, extra) => ({ config: c.config, state: c.state, dir: c.dir, platform: c.platform, ...extra });

function understandReady(c) {
  const { state, dir } = c;
  const orderFile = path.join(dir, 'work-order.json');
  if (fs.existsSync(orderFile)) {
    const kept = path.join(dir, 'understand', `work-order-r${state.round.understand}.json`);
    fs.mkdirSync(path.dirname(kept), { recursive: true });
    fs.renameSync(orderFile, kept);
  }
  state.round.understand += 1;
  const round = state.round.understand;
  const m = model(c, state.orchestrator);
  const inputs = { notes: state.notes, reports: state.fix ? state.fix.reports : [], result: state.fix ? state.fix.result : undefined, grew: state.grew };
  writeBrief(dir, 'understand', 'explorer', round, renderBrief('explorer', briefContext(c, { model: model(c, 'explorer'), inputs: { notes: [], reports: [] } })));
  writeBrief(dir, 'understand', 'orchestrator', round, renderBrief('orchestrator', briefContext(c, { model: m, inputs })));
  state.step = 'waiting';
  return { action: dispatch(c, 'understand', [[{ key: 'orchestrator', agent: 'orchestrator', model: m }]]), say: say('understand', `the Orchestrator sizes and routes the task (${m}).`) };
}

function understandWaiting(c) {
  const { state, dir } = c;
  const round = state.round.understand;
  const { order, problems } = readWorkOrder(dir);
  if (!order && problems.length === 0 && stillWorking(c)) return working(c);
  const invalid = order ? validateWorkOrder(order, c.config) : [];
  const small = state.orchestrator === 'orchestrator_small';
  const usable = order && invalid.length === 0;
  // The small Orchestrator plans S tasks only: a larger one is planned again by the full Orchestrator.
  const tooLarge = usable && small && order.size !== 'S';
  const reportFile = tasks.stageFile(dir, 'understand', 'orchestrator', round, 'md');

  // What the task needs from the repos it names is checked first: a missing folder or command is for the
  // developer to set up, not for the Orchestrator to plan around.
  const named = order && Array.isArray(order.repos) ? order.repos.filter((id) => (c.config.repos || []).some((r) => r.id === id)) : [];
  const missing = tasks.preflight(c.config, named, c.platform, c.env);
  if (missing.length) return fix(missing);

  if (!usable || tooLarge) {
    const why = tooLarge ? [`The first Orchestrator run sized the task ${order.size}. A task of that size is planned by the full Orchestrator.`]
      : problems.length || invalid.length ? [...problems, ...invalid] : ['No work order was written.'];
    if (small) state.orchestrator = 'orchestrator';
    else if (state.redo < 1) state.redo += 1;
    else {
      const own = readReport(reportFile);
      return needsYou(c, `The Orchestrator left no usable work order in two runs. ${why.join(' ')}`, {
        headline: 'no usable work order', questions: own ? own.questions : [], notes: own ? own.notes : [], report: own ? reportFile : undefined,
        change: { stage: 'understand', step: 'ready', reset: [] },
      });
    }
    const note = tasks.stageFile(dir, 'understand', 'problems', round, 'md');
    writeFileAtomic(note, ['# The last run left no usable work order', '', ...why.map((w) => `- ${w}`),
      ...(fs.existsSync(reportFile) ? ['', `The report of that run: \`${reportFile}\`.`] : []), ''].join('\n'));
    state.notes.push(note);
    state.step = 'ready';
    return null;
  }

  const old = state.size;
  const m = model(c, state.orchestrator);
  const entries = [{ key: 'orchestrator', agent: 'orchestrator', model: m, path: reportFile, limit: lineLimit(c.config, m), report: readReport(reportFile) }];
  const context = readContext(dir);
  const found = [
    context.context ? `The Explorer found ${context.context.found.length} ${context.context.found.length === 1 ? 'place' : 'places'}.` : 'The Explorer left no usable context.json.',
    ...context.problems, ...order.risks.map((r) => `Risk: ${r}`),
  ];
  state.redo = 0;
  state.size = order.size;

  // Questions and no Build agent: nothing can be built until the developer answers. The notes so far are
  // kept, so the next run of the Orchestrator still sees them beside the answer.
  if (order.agents.length === 0) {
    const report = stageReport(c, 'understand', entries, [`Size ${order.size}: ${order.summary}`, 'No Build agent: the Orchestrator needs an answer first.', ...found],
      order.questions, [], 'Nothing until you answer.');
    return needsYou(c, 'The Orchestrator cannot plan this until you answer.', {
      headline: 'the Orchestrator needs an answer', questions: shown(order.questions, report), notes: report.notes, report: report.file,
      change: { stage: 'understand', step: 'ready', reset: [] },
    });
  }

  // A plan made because the tests kept failing replaces one that did not work: the developer sees it, in Auto too.
  const evidence = state.fix;
  const replanned = Boolean(evidence) && evidence.from === 'test';
  state.notes = [];
  state.fix = null;
  const agents = withKeys(order).map((a) => `${a.key} in ${repoOf(c, a.repo).name}`).join(', ');
  const facts = [`Size ${order.size}: ${order.summary}`, `Build agents: ${agents}.`, ...found];
  // Not a question, but a decision the developer should see once: it stays among the questions, so Auto asks.
  // A Continue does not leave it open: only a real question is kept as passed over.
  const notice = order.size === 'S' ? null : `The Design and Plan stages are not in this version: this ${order.size} task goes from the work order straight to Build.`;
  const asks = [...order.questions, ...(notice ? [notice] : [])];
  const report = stageReport(c, 'understand', entries, facts, asks, [], `Build: ${agents}.`);
  const grew = old !== null && RANK.indexOf(order.size) > RANK.indexOf(old);
  const questions = shown(order.questions, report, asks);
  return raise(c, {
    checkpoint: grew || replanned ? 'task_grew' : 'work_order',
    headline: replanned ? 'a new plan after the tests kept failing' : grew ? `from ${old} to ${order.size}` : `size ${order.size}`, ask: 'Start Build?', detail: order.summary,
    report: report.file, affected: affects(c, order.repos), next: `Build starts: ${agents}.`, questions, open: questions.filter((q) => q !== notice), notes: report.notes,
    // A change to such a plan is planned with the failing tests before it, and its plan is shown too.
    then: { stage: 'build', step: 'ready' }, change: { stage: 'understand', step: 'ready', ...(replanned ? { fix: evidence } : {}) },
  });
}

function buildEntries(c, order) {
  return withKeys(order).map((e) => ({ ...e, model: model(c, e.agent) }));
}

function buildReady(c) {
  const { state, dir } = c;
  const { order } = readWorkOrder(dir);
  const missing = order && Array.isArray(order.repos) ? tasks.preflight(c.config, order.repos, c.platform, c.env) : [];
  if (missing.length) return fix(missing);
  const invalid = order ? validateWorkOrder(order, c.config, { script: true }) : ['There is no work order.'];
  if (invalid.length === 0 && order.agents.length === 0) invalid.push('It names no Build agent.');
  if (invalid.length) {
    return needsYou(c, `The work order cannot be used. ${invalid.join(' ')}`, { headline: 'the work order cannot be used', change: { stage: 'understand', step: 'ready', reset: [] } });
  }

  // Every repo is put on the task branch each time Build starts: the developer may have switched since.
  const branch = branchName(c.config.delivery.branch, state.id);
  const warnings = [];
  for (const id of order.repos) {
    const prepared = prepareRepo(repoOf(c, id), branch);
    if (prepared.problem) return fix([prepared.problem]);
    warnings.push(...prepared.warnings);
    if (!state.repos[id]) state.repos[id] = { branch: prepared.branch, base: prepared.base, ...(prepared.warnings.length ? { warnings: prepared.warnings } : {}) };
  }

  state.round.build += 1;
  // Where the round starts from: a round that leaves every repo as it found it changed nothing.
  state.build_before = Object.fromEntries(order.repos.map((id) => [id, fingerprintRepo(repoOf(c, id), state.repos[id].base)]));
  const entries = buildEntries(c, order);
  const inputs = { notes: state.notes, reports: state.fix ? state.fix.reports : [] };
  for (const entry of entries) {
    writeBrief(dir, 'build', entry.key, state.round.build, renderBrief('build', briefContext(c, { order, entry, model: entry.model, inputs })));
  }
  state.step = 'waiting';
  return { action: dispatch(c, 'build', waves(entries)), say: say('build', [`${entries.map((e) => `${e.key} in ${repoOf(c, e.repo).name}`).join(', ')}.`, ...warnings].join(' ')) };
}

function buildWaiting(c) {
  const { state, dir } = c;
  const { order } = readWorkOrder(dir);
  if (!order) return needsYou(c, 'The work order is gone.', { headline: 'the work order cannot be used', change: { stage: 'understand', step: 'ready', reset: [] } });
  const got = collect(c, 'build', buildEntries(c, order));
  if (!got.items) return got;

  const never = Array.isArray((c.config.trivial || {}).never) ? c.config.trivial.never : [];
  const measures = order.repos.map((id) => {
    const repo = repoOf(c, id);
    const { branch, base } = state.repos[id];
    return { id, name: repo.name, path: repo.path, branch, base, ...measureRepo(repo, base, never) };
  });
  // Once a round says yes the task's change stays sensitive: a later round that only adds a test would say no
  // for the same product change. A missing answer counts as yes for its own round only.
  const said = got.items.map((i) => i.report.markers.sensitive);
  if (said.includes('yes')) state.sensitive = true;
  const sensitive = state.sensitive || !said.every((s) => s === 'no') ? 'yes' : 'no';
  const judged = state.path === 'fast' ? judgeTrivial(measures, c.config.trivial, sensitive) : null;
  writeFileAtomic(tasks.stageFile(dir, 'build', 'diff', state.round.build, 'json'), JSON.stringify({ repos: measures, trivial: judged }, null, 2) + '\n');

  const changed = measures.some((m) => m.files.length > 0);
  // Every repo is exactly as the tests last passed on it: running them again would say the same, so the Test
  // stage is left out. A task from before 0.2.5 kept no fingerprint and is tested as before.
  // shortcut: a file git ignores is not in the fingerprint, so a round that changes only such a file is not
  // tested again; count ignored files when a pod's tests read one.
  const tested = state.tested;
  const same = Boolean(tested) && measures.every((m) => Boolean(tested.repos[m.id]) && tested.repos[m.id] === fingerprintRepo(m, m.base));
  const after = stageAfter(c, same ? 'test' : 'build');
  const exceptions = got.items.flatMap((i) => i.report.markers.exceptions.map((x) => ({ key: i.key, text: x })));
  // Sent back by failing tests, the round left every repo as it found it: more rounds would repeat this one.
  // Any other round with nothing to change goes on, since the branch holds the work. A policy exception is
  // put to the developer first. A round started before 0.2.3 has no starting point and is not judged.
  const before = state.build_before;
  const stuck = changed && exceptions.length === 0 && Boolean(before) && Boolean(state.fix) && state.fix.from === 'test'
    && measures.every((m) => fingerprintRepo(m, m.base) === before[m.id]);
  const facts = [
    ...measures.map((m) => `${m.name}: ${count(m.product_files, 'product file')}, ${count(m.product_lines, 'product line')} and ${count(m.test_lines, 'test line')} changed on ${m.branch}.`),
    `Sensitive change: ${sensitive}.`,
    ...Object.values(state.repos).flatMap((r) => r.warnings || []),
    ...(judged ? (judged.trivial ? ['Measured as trivial.'] : judged.reasons.map((r) => `Not trivial: ${r}`)) : []),
    ...exceptions.map((x) => `Not done, a policy needs your yes: ${x.key}: ${x.text}`),
    ...(same ? [`The tests were not run again: no file changed since the Test stage of round ${tested.round}.`] : []),
  ];
  const report = stageReport(c, 'build', got.items, facts, [], [], !changed ? 'Nothing: Build changed no file.' : stuck ? 'Nothing: this round changed no file and the tests still fail.' : `${title(after.stage)}.`);
  // The notes stay: Build runs again with them and with the developer's answer.
  if (!changed) {
    return needsYou(c, 'Build changed no file.', {
      headline: 'Build changed no file', questions: report.questions, notes: report.notes, report: report.file, change: { stage: 'build', step: 'ready', reset: [] },
    });
  }
  if (stuck) {
    // Going on to Review with the failure on record is a real choice, as it is when the whole loop is used up.
    // The failure goes with the answer that sends Build back, not with the one that passes it over.
    const evidence = state.fix;
    state.fix = null;
    const review = stageAfter(c, 'test');
    return needsYou(c, 'Build changed nothing and the tests still fail.', {
      headline: 'Build changed nothing and the tests still fail', questions: report.questions, notes: report.notes, report: report.file,
      then: review, next: `${title(review.stage)} starts, with the failing tests on record.`,
      change: { stage: 'build', step: 'ready', fix: evidence, reset: ['test'] },
    });
  }
  state.notes = [];
  state.fix = null;

  if (judged && !judged.trivial) {
    state.path = 'full';
    state.size = 'S';
    state.orchestrator = 'orchestrator_small';
    state.grew = judged.reasons;
    return raise(c, {
      checkpoint: 'task_grew', headline: 'the change is not trivial', ask: 'Plan what is left?', detail: judged.reasons.join(' '), report: report.file,
      affected: affects(c, order.repos), next: 'The Orchestrator plans what is left. Then the task goes on, on the full path.',
      questions: report.questions, notes: report.notes, then: { stage: 'understand', step: 'ready' }, change: { stage: 'understand', step: 'ready' },
    });
  }
  if (exceptions.length) {
    // A question shown beside the exception counts as asked. Going on without the exception is not a yes to
    // it, so only the questions are kept as left open.
    if (report.questions.length) state.build_asked = state.round.understand;
    return raise(c, {
      open: report.questions,
      checkpoint: 'policy_exception', headline: 'a policy needs your yes', ask: 'Go on without it?',
      detail: 'A Build agent left something undone because a pod policy needs your yes for it.', report: report.file,
      affected: affects(c, order.repos), next: `${title(after.stage)} starts without it. To allow it, choose "Continue with a change" and say so.`,
      // A question a Build agent asks beside the exception is shown with it, never dropped.
      questions: unique([...exceptions.map((x) => x.text), ...report.questions]), notes: report.notes, then: after, change: { stage: 'build', step: 'ready' },
    });
  }
  // A Build agent that asks is never passed over because files changed: another agent's work, or an earlier
  // round's, would otherwise send the task on to Test with the question lost.
  if (report.questions.length) {
    // Asked once for each work order. After a Continue, what later rounds ask is shown and kept, and not put
    // to the developer again. An answer in words, or a new work order, starts the count again.
    if (state.build_asked !== state.round.understand) {
      state.build_asked = state.round.understand;
      return needsYou(c, 'A Build agent needs an answer.', {
        headline: 'a Build agent needs an answer', questions: report.questions, notes: report.notes, report: report.file,
        then: after, next: `${title(after.stage)} starts, with the question left open.`, change: { stage: 'build', step: 'ready', reset: [] },
      });
    }
    // The developer has not seen these, so no brief calls them seen: the Reviewer reads them in Build's report.
    state.decisions = [...decisions(state), { kind: 'not-asked', stage: 'build', question: report.file, questions: report.questions }];
    facts.push(...report.questions.map((q) => `Not asked again, left open: ${q}`)); // the lines the session shows
  }
  goTo(c, after.stage, after.step);
  return null;
}

function testReady(c) {
  if (isRunning(c.dir, c.now())) return { action: { type: 'wait', message: 'The tests are still running.' }, say: say('test', 'the tests are still running.') };
  return {
    action: { type: 'run', command: `node "${path.join(c.pluginRoot, 'scripts', 'task.js')}" test ${c.state.id}` },
    say: say('test', 'running the build and test commands of the changed repos.'),
  };
}

const testerEntry = (c) => ({ key: 'tester', agent: 'tester', model: model(c, 'tester') });
const resultFile = (c) => tasks.stageFile(c.dir, 'test', 'result', c.state.round.test, 'json');

// Closes a Test round: the stage report, then on to Review, back to Build, or to the Orchestrator.
function finishTest(c, items) {
  const { state } = c;
  const result = readJson(resultFile(c));
  // A missing "Result" line counts as fail.
  const failed = result.result === 'fail' || (items.length > 0 && items[0].report.markers.result !== 'pass');
  const ran = result.repos.some((r) => r.build === 'pass' || r.test === 'pass');
  // A check the Tester could not run here is no failure. It is shown with what the run skipped, and kept for
  // the review, where a person sees it. A round with no Tester, or one that ran every check, keeps none.
  const notRun = items.flatMap((i) => i.report.markers.not_run || []).map((x) => `Not run here: ${x}`);
  state.not_run = notRun;
  const left = [...result.open, ...notRun];
  const facts = [failed ? 'The tests failed.' : ran ? 'The tests passed.' : 'No build or test command ran.', ...left, ...result.repos.map((r) => `${r.name}: build ${r.build}, test ${r.test}${r.missing_env ? `, not set: ${r.missing_env.join(', ')}` : ''}${r.output ? `, output in ${path.basename(r.output)}` : ''}.`)];
  const again = state.returns.test < LIMITS.test;
  const reroute = !again && state.returns.reroute < LIMITS.reroute;
  const after = stageAfter(c, 'test');
  const next = !failed ? `${title(after.stage)}.` : again ? 'Back to Build with what failed.' : reroute ? 'The Orchestrator routes the task again.' : 'Nothing until you answer.';
  // What the run skipped is not a question, but the developer should see it once: it stays among the questions.
  const report = stageReport(c, 'test', items, facts, left, [], next);
  // What a passing run tested is kept: a Build round that leaves it so is not tested again. A failing run keeps
  // nothing, so an earlier pass is never taken for this one.
  state.tested = failed ? null : { round: state.round.test, repos: state.testing || {} };
  if (!failed) {
    goTo(c, after.stage, after.step);
    return null;
  }
  const evidence = { from: 'test', reports: [items.length ? items[0].path : report.file], result: resultFile(c) };
  if (again) {
    state.returns.test += 1;
    state.fix = evidence;
    goTo(c, 'build', 'ready');
    return null;
  }
  if (reroute) {
    state.returns.reroute += 1;
    state.returns.test = 0;
    state.orchestrator = 'orchestrator';
    state.fix = evidence;
    if (state.path === 'fast') {
      state.path = 'full';
      state.size = 'S';
      state.grew = ['The tests kept failing on the fast path.'];
    }
    goTo(c, 'understand', 'ready');
    return null;
  }
  // The whole loop is used up. Going on to Review with the failure on record is a real choice: the developer
  // may know that the failure is not this change's.
  // What the run skipped is shown, but a Continue leaves only the Tester's own questions open.
  return needsYou(c, 'The tests still fail after two returns to Build and a new plan from the Orchestrator.', {
    headline: 'the tests still fail', questions: report.questions, open: items.flatMap((i) => i.report.questions), notes: report.notes, report: report.file,
    then: after, next: `${title(after.stage)} starts, with the failing tests on record.`,
    change: { stage: 'build', step: 'ready', fix: evidence, reset: ['test', 'reroute'] },
  });
}

function testRan(c) {
  const { state, dir } = c;
  const result = readJson(resultFile(c));
  const { order } = readWorkOrder(dir);
  const checks = order && Array.isArray(order.checks) ? order.checks : [];
  // The Tester runs only when something failed or the work order lists a check no script can run.
  if (result.result === 'pass' && checks.length === 0) return finishTest(c, []);
  const entry = testerEntry(c);
  writeBrief(dir, 'test', 'tester', state.round.test, renderBrief('tester', briefContext(c, { order, model: entry.model, inputs: { notes: [], reports: [], result: resultFile(c) } })));
  state.step = 'waiting';
  return { action: dispatch(c, 'test', [[entry]]), say: say('test', result.result === 'fail' ? 'the tests failed. The Tester finds what failed.' : 'the Tester runs the checks of the work order.') };
}

function testWaiting(c) {
  const got = collect(c, 'test', [testerEntry(c)]);
  return got.items ? finishTest(c, got.items) : got;
}

// The fast path is reviewed on the cheaper model. The effort is always high.
const reviewerEntry = (c) => ({ key: 'reviewer', agent: 'reviewer', model: model(c, c.state.path === 'fast' ? 'reviewer_trivial' : 'reviewer'), effort: 'high' });

function reviewReady(c) {
  const { state, dir } = c;
  state.round.review += 1;
  const entry = reviewerEntry(c);
  const { order } = readWorkOrder(dir);
  const tested = state.round.test > 0 && fs.existsSync(resultFile(c));
  const inputs = {
    notes: state.notes,
    reports: ['build', ...(tested ? ['test'] : [])].map((s) => stageReportFile(c, s)),
    diff: readJson(tasks.stageFile(dir, 'build', 'diff', state.round.build, 'json')),
    result: tested ? resultFile(c) : undefined,
  };
  writeBrief(dir, 'review', 'reviewer', state.round.review, renderBrief('reviewer', briefContext(c, { order, model: entry.model, inputs })));
  state.step = 'waiting';
  return { action: dispatch(c, 'review', [[entry]]), say: say('review', `the Reviewer reads the change (${entry.model}).`) };
}

function reviewWaiting(c) {
  const { state } = c;
  const got = collect(c, 'review', [reviewerEntry(c)]);
  if (!got.items) return got;
  const [item] = got.items;
  // A missing "Verdict" line counts as changes.
  const approve = item.report.markers.verdict === 'approve';
  const findings = { from: 'review', reports: [item.path] };
  // The Reviewer says that it cannot approve without an answer, or it asks while a question the developer
  // passed over is still open. Another round could not settle that, so the developer is asked now, and going
  // on without an answer is not offered.
  const asks = item.report.questions;
  const waits = !approve && (item.report.markers.needs_answer === 'yes' || (asks.length > 0 && leftOpen(state).open.length > 0));
  const usedUp = !approve && state.returns.review >= LIMITS.review;
  const next = approve ? 'The task closes. The work stays uncommitted on its branch.'
    : waits || usedUp ? 'Nothing until you answer.'
      : `Build runs again with the review's findings${asks.length ? `, with the ${asks.length === 1 ? 'question' : 'questions'} left open` : ''}.`;
  // What the Test stage skipped has no checkpoint of its own: it is put before the developer here.
  // So is a check the Tester could not run here.
  const skipped = [...(state.round.test > 0 && fs.existsSync(resultFile(c)) ? readJson(resultFile(c)).open : []), ...(state.not_run || [])];
  // The verdict is the first line. A summary that repeats it is not shown twice; what else that line says is kept.
  const lines = item.report.summary.map((line) => line.replace(VERDICT_LINE, '')).filter((line) => line.trim() !== '');
  const report = stageReport(c, 'review', got.items, [`Verdict: ${approve ? 'approve' : 'changes'}.`, ...lines], skipped, [], next);
  state.notes = [];
  if (waits) {
    return needsYou(c, 'The review cannot approve without your answer.', {
      headline: 'the review needs your answer', questions: report.questions, notes: report.notes, report: report.file,
      change: { stage: 'build', step: 'ready', fix: findings, reset: ['review'] },
    });
  }
  if (usedUp) {
    return needsYou(c, 'The review still asks for changes after two returns to Build.', {
      headline: 'the review still asks for changes', questions: report.questions, notes: report.notes, report: report.file,
      change: { stage: 'build', step: 'ready', fix: findings, reset: ['review'] },
    });
  }
  return raise(c, {
    checkpoint: 'review_result', headline: approve ? 'approved' : 'changes asked', ask: approve ? 'Close the task?' : 'Run Build again?', report: report.file,
    // What the Test stage skipped is shown here, but only the Reviewer's own questions can be left open.
    affected: affects(c, Object.keys(state.repos)), next, questions: report.questions, open: asks, notes: report.notes,
    then: approve ? { stage: 'close', step: 'ready' } : { stage: 'build', step: 'ready', bump: 'review', fix: findings },
    change: { stage: 'build', step: 'ready', ...(approve ? {} : { fix: findings }) },
  });
}

function closeReady(c) {
  const { state } = c;
  state.status = 'done';
  tasks.appendTaskNote(c.dir, `- ${day(c)} Done. Size ${state.size}, ${state.path} path. The work is uncommitted on ${[...new Set(Object.values(state.repos).map((r) => r.branch))].join(', ')}.`);
  tasks.unregisterTask(c.env, c.dir);
  return ended(c);
}

const STEPS = {
  'understand.ready': understandReady, 'understand.waiting': understandWaiting,
  'build.ready': buildReady, 'build.waiting': buildWaiting,
  'test.ready': testReady, 'test.ran': testRan, 'test.waiting': testWaiting,
  'review.ready': reviewReady, 'review.waiting': reviewWaiting,
  'close.ready': closeReady,
};

// ctx: { config, dir, env, platform, pluginRoot, now, session? }
async function next(ctx) {
  const state = tasks.readState(ctx.dir);
  const before = JSON.stringify(state);
  const c = { ...ctx, state, show: [] };
  // The state is written only when it changed: the test command writes it too, while "next" may be waiting.
  const done = (r) => {
    if (JSON.stringify(state) !== before) tasks.writeState(ctx.dir, state);
    return { id: state.id, dir: ctx.dir, stage: state.stage, step: state.step, say: r.say, show: c.show, ...(c.note ? { note: c.note } : {}), action: r.action };
  };

  if (state.status === 'done') return done(ended(c));
  const planMode = () => done(fix([{ message: 'Plan mode is on. The harness cannot write in Plan mode.', fix: 'Leave Plan mode, then continue.' }]));
  if (state.status === 'blocked') {
    // A parked question is asked once the mode allows it. Until then the task keeps waiting, and nothing is written.
    if (!state.asking) return done(ended(c));
    const value = recordedMode(c);
    if (value === 'plan') return planMode();
    const decision = decide({ checkpoint: state.asking.checkpoint, approvals: c.config.approvals, mode: value, quiet: state.quiet, size: state.size, questions: 0 });
    if (!decision.ask) return done(ended(c));
    state.status = 'running';
    state.asking = { ...state.asking, reason: decision.reason, parked: false };
    tasks.logApproval(c.dir, { at: c.now().toISOString(), checkpoint: state.asking.checkpoint, mode: value, outcome: 'asked', reason: decision.reason });
    return done({ action: askAction(state.asking), say: `Checkpoint: ${state.asking.ask.header}.` });
  }
  const request = path.join(ctx.dir, 'request.md');
  if (!fs.existsSync(request) || fs.readFileSync(request, 'utf8').trim() === '') {
    return done(fix([{ message: 'The task has no request yet.', fix: `Write what is asked to ${request}, then continue.` }]));
  }
  if (recordedMode(c) === 'plan') return planMode();

  if (state.status === 'stopped') state.status = 'running';
  if (state.asking) return done({ action: askAction(state.asking), say: `Checkpoint: ${state.asking.ask.header}.` });

  // A task started after a prompt knows the mode at its first step. One that does not, as with a test home or
  // after an approved plan, says the line at the first step that can read it, once its first agent has
  // started. A task that has passed a checkpoint says nothing.
  if (!state.mode_said && state.asked.length === 0 && !state.quiet) {
    const line = MODE_LINE[recordedMode(c)];
    if (line) {
      state.mode_said = true;
      c.note = line;
    }
  }

  for (;;) {
    const step = STEPS[`${state.stage}.${state.step}`];
    if (!step) throw new ConfigError('bad-state', `The task is at ${state.stage}.${state.step}, which is not a step of this version.`);
    const r = step(c);
    if (r) return done(r);
  }
}

function answer(ctx, checkpoint, choice, notePath) {
  const state = tasks.readState(ctx.dir);
  if (!state.asking || state.asking.checkpoint !== checkpoint) throw new ConfigError('not-asking', `No question is open for "${checkpoint}" in task ${state.id}.`);
  // A parked question is answered here too, in any mode: the developer's own words are always taken.
  // A task that waits is already stopped, so "stop" is not an answer to it.
  const parked = Boolean(state.asking.parked);
  const offered = (state.asking.choices || CHOICES).filter((c) => !(parked && c === 'stop'));
  if (!offered.includes(choice)) throw new ConfigError('bad-choice', `The answer must be one of: ${offered.join(', ')}.`);
  if (choice === 'change' && (!notePath || !fs.existsSync(notePath))) {
    throw new ConfigError('no-note', 'A change needs a note file with the developer\'s own words.');
  }
  const c = { ...ctx, state, show: [] };
  const { then, change, reason } = state.asking;
  tasks.logApproval(ctx.dir, {
    at: ctx.now().toISOString(), checkpoint, mode: recordedMode(c), outcome: parked ? 'answered' : 'asked', reason, answer: choice, ...(choice === 'change' ? { note: notePath } : {}),
  });
  if (choice === 'stop') state.status = 'stopped'; // the question stays open: the next call asks it again
  else {
    state.status = 'running';
    // What the developer decides here holds for the rest of the task: every later brief names it.
    const asked = { stage: state.stage, question: state.asking.file };
    if (choice === 'change') {
      state.notes.push(notePath);
      state.decisions = [...decisions(state), { kind: 'answer', ...asked, note: notePath }];
      state.build_asked = null;
    } else {
      const open = state.asking.open || state.asking.questions || [];
      if (open.length) state.decisions = [...decisions(state), { kind: 'left-open', ...asked, questions: open }];
    }
    proceed(c, choice === 'change' ? change : then);
  }
  tasks.writeState(ctx.dir, state);
  return { ok: true, status: state.status };
}

module.exports = { next, answer };
