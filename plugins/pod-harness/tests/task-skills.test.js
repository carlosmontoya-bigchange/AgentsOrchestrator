'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pluginRoot } = require('./helpers');
const { COMMANDS } = require('../scripts/cli.js');
const { TASK_COMMANDS } = require('../scripts/task.js');

const read = (file) => fs.readFileSync(path.join(pluginRoot, file), 'utf8');
const skill = (name) => read(`skills/${name}/SKILL.md`);
const front = (text) => text.slice(0, text.indexOf('\n---', 4));
const setupStep = (n) => { const text = skill('setup'); return text.slice(text.indexOf(`### ${n}. `), n === 12 ? undefined : text.indexOf(`### ${n + 1}. `)); };

test('task and resume have frontmatter with name, description, model sonnet and effort medium', () => {
  for (const name of ['task', 'resume']) {
    const head = front(skill(name));
    assert.match(head, new RegExp(`^---\\r?\\nname: ${name}\\r?\\n`));
    assert.match(head, /\ndescription: .{40,}/);
    assert.match(head, /\nmodel: sonnet(\r?\n|$)/);
    assert.match(head, /\neffort: medium(\r?\n|$)/);
  }
  assert.match(front(skill('task')), /\nargument-hint: <what to do, or a work item id>/);
});

test('every task.js command a skill names exists', () => {
  for (const name of ['task', 'resume', 'setup', 'doctor', 'export']) {
    const text = skill(name);
    for (const m of text.matchAll(/task\.js" ([a-z-]+)/g)) assert.ok(TASK_COMMANDS.includes(m[1]), `${name}: task.js ${m[1]}`);
    for (const m of text.matchAll(/cli\.js" ([a-z-]+)/g)) assert.ok(COMMANDS.includes(m[1]), `${name}: cli.js ${m[1]}`);
  }
  const used = [...skill('task').matchAll(/task\.js" ([a-z-]+)/g)].map((m) => m[1]);
  for (const command of ['start', 'next', 'answer', 'quiet', 'intake']) assert.ok(used.includes(command), `task never runs ${command}`);
  assert.ok(skill('resume').includes('task.js" status'));
});

test('task handles every action type the engine returns', () => {
  const text = skill('task');
  for (const type of ['dispatch', 'run', 'wait', 'ask', 'fix', 'end']) assert.ok(text.includes('`' + type + '`'), type);
  assert.match(text, /subagent_type/);
  assert.match(text, /exactly as given/);
  assert.match(text, /in the background/);
});

test('task passes the session id on start and next', () => {
  const text = skill('task');
  assert.match(text, /task\.js" start [^\n]*--session \$\{CLAUDE_SESSION_ID\}/);
  assert.match(text, /task\.js" next <id> --session \$\{CLAUDE_SESSION_ID\}/);
});

test('task never asks for a typed phrase and names no outward action as its own', () => {
  const text = skill('task');
  assert.match(text, /[Nn]ever ask the developer to type an approval phrase/);
  assert.match(text, /question dialog/);
  assert.match(text, /no commit, push, pull request or tracker write/);
  assert.doesNotMatch(text, /type (the word|"|`)?(Accept|Approve|yes)/i);
  for (const outward of ['git push', 'git commit', 'gh pr', 'az repos']) assert.equal(text.includes(outward), false, outward);
  assert.match(text, /secret/i);
});

test('task writes only the request, the item and change notes, and gives an agent only its prompt', () => {
  const text = skill('task');
  assert.match(text, /[Nn]ever edit `state\.json`, a work order, a brief or a stage report/);
  assert.match(text, /only the `prompt`/);
  assert.match(text, /customer/); // an item's customer names and data stay out of item.md
  assert.match(text, /read-only/);
});

test('task offers the pod\'s skill for a work item before Start, and starts nothing when the developer refines first', () => {
  const text = skill('task');
  const step = text.slice(text.indexOf('5. ', text.indexOf('## 1. Intake')), text.indexOf('## 2. Start'));
  assert.ok(step.length > 200, step);
  assert.match(step, /If the request names a work item, run `node "\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/task\.js" intake --session \$\{CLAUDE_SESSION_ID\}`\. It writes nothing\./);
  for (const fixed of ['Header `Item`', 'Refine item <id> first with <skill>?', '`Start the task`', 'The task starts with the item as it is.',
    '`Refine the item first`', 'The task is not started. The pod\'s skill opens on this item.',
    'Nothing of the task is started. When the item is right, `/pod-harness:task <id>` starts it.',
    'Your pod has a skill for work items: `<skill>`. To use it first, stop here and run it on `<id>`.']) assert.ok(step.includes(fixed), fixed);
  assert.ok(step.indexOf('`Start the task`') < step.indexOf('`Refine the item first`'));
  assert.match(step, /with the Skill tool, with the item id as its argument/);
  assert.match(step, /not installed/);
  assert.match(step, /already ran on this item in this conversation/);
  assert.match(step, /ask nothing for this task/);
  assert.match(step, /In Plan mode this line is part of the plan you present\./);
  assert.match(step, /start nothing and write no file/);
  assert.ok(text.indexOf('task.js" intake') < text.indexOf('task.js" start'));
});

test('a blocked task takes the choice the developer\'s words ask for, or a change', () => {
  const text = skill('task');
  const blocked = text.slice(text.indexOf('### A blocked task'), text.indexOf('### Asking nothing'));
  assert.ok(blocked.length > 200);
  assert.ok(blocked.includes('`choices`'));
  assert.match(blocked, /plainly ask for what a listed choice does/);
  // A wrong change costs a round; a wrong continue drops what the developer decided. So the doubt goes to a change,
  // and the only other answer is written out, not left as a blank to fill.
  assert.ok(blocked.includes('answer <id> needs_you continue'));
  assert.equal(blocked.includes('<choice>'), false);
  assert.match(blocked, /If they also answer a question or ask for anything more, or you are not sure, it is a change\./);
  assert.match(blocked, /Never send a choice that is not listed\./);
  assert.match(blocked, /Otherwise their words are a change/);
  assert.ok(blocked.includes('answer <id> needs_you change "@<full path of the note>"'));
  const continuing = text.slice(text.indexOf('## Continuing a task'), text.indexOf('## Plan mode'));
  assert.match(continuing, /answer with them as "A blocked task" says/);
  assert.match(skill('resume'), /picks one of the answers the task lists, or restarts the stage that stopped/);
});

test('task starts in Plan mode only after plan approval', () => {
  const text = skill('task');
  const plan = text.slice(text.indexOf('## Plan mode'), text.indexOf('## ', text.indexOf('## Plan mode') + 5));
  assert.ok(plan.length > 100);
  assert.match(plan, /run nothing that writes/i);
  assert.match(plan, /plan approval/);
  assert.ok(text.indexOf('## Plan mode') < text.indexOf('task.js" start'), 'Plan mode is handled before anything is started');
});

test('resume lists the open tasks, then continues in the task skill', () => {
  const text = skill('resume');
  assert.match(text, /not `done`/);
  assert.match(text, /`pod-harness:task` skill with the Skill tool/);
  assert.match(text, /Loop/);
  assert.match(text, /argument-hint: \[task id\]/);
});

test('setup probes the agents in step 1, asks for skills in step 4, counts with trivial-count in step 8 and asks the branch pattern in step 11', () => {
  assert.match(setupStep(1), /pod-harness:explorer/);
  assert.match(setupStep(1), /pod-harness:orchestrator/);
  assert.match(setupStep(1), /Reply with the single word: ready/);
  assert.match(setupStep(1), /haiku[^\n]*sonnet[^\n]*opus/);
  assert.match(setupStep(1), /costs a few small agent runs/);
  assert.match(setupStep(4), /Which skills should each agent use\?/);
  assert.match(setupStep(4), /set base Skills '\{"backend":\["<skill>"\]\}'/);
  assert.match(setupStep(4), /Does your pod have a skill that prepares a work item before work starts, such as refining it\?/);
  assert.ok(setupStep(4).includes('set base Skills \'{"intake":["<plugin>:<skill>"]}\''));
  assert.match(setupStep(4), /only when the tracker is not `none`/);
  assert.match(setupStep(4), /Every member then needs pod-harness 0\.2\.6 or later: the exported base says so, and an older plugin refuses to import it\./);
  assert.ok(skill('setup').includes('| `/pod-harness:setup teams` | the team limits, models and skills in step 4 |'));
  assert.match(setupStep(8), /cli\.js" trivial-count/);
  assert.match(setupStep(8), /ignore case/);
  assert.equal(setupStep(8).includes('Glob tool'), false);
  assert.match(setupStep(11), /task\/\{id\}/);
  assert.match(setupStep(11), /"branch":/);
});

test('every skill says how to use a test home in Bash and in PowerShell', () => {
  for (const name of ['setup', 'doctor', 'export']) {
    const text = skill(name);
    assert.ok(text.includes('POD_HARNESS_HOME="<folder>"'), `${name}: Bash`);
    assert.ok(text.includes('$env:POD_HARNESS_HOME = \'<folder>\''), `${name}: PowerShell`);
  }
});

test('doctor runs the probe only with the agents argument, and explains an error that names a file', () => {
  const text = skill('doctor');
  assert.match(text, /\/pod-harness:doctor agents/);
  assert.match(text, /probe was not run/);
  assert.match(text, /`file`/);
  assert.match(front(text), /\nargument-hint: \[agents\]/);
});

test('export asks before overwriting and stops on an invalid base', () => {
  const text = skill('export');
  assert.match(text, /`exists`[^\n]*ask/i);
  assert.match(text, /--force/);
  assert.match(text, /`invalid-base`[^\n]*stop/i);
});

test('the README documents the five commands and the Claude Code version', () => {
  const text = read('README.md');
  for (const name of ['setup', 'doctor', 'export', 'task', 'resume']) assert.ok(text.includes(`/pod-harness:${name}`), name);
  assert.match(text, /Claude Code 2\.1\.292 or later/);
  assert.match(text, /## How a task runs/);
  assert.match(text, /cmd\.exe/);
  assert.match(text, /\/bin\/sh/);
  assert.match(text, /blocked/);
  assert.match(text, /mode\.json/);
  assert.match(text, /uncommitted/);
  for (const later of ['Design', 'Plan', 'Deliver']) assert.ok(text.includes(later), later);
  assert.equal(/Phase 1 sets up only|Nothing runs tasks yet/.test(text), false, 'the README no longer says nothing runs');
});

test('plugin.json is at 0.2.8 and the marketplace describes running tasks', () => {
  const plugin = JSON.parse(read('.claude-plugin/plugin.json'));
  assert.equal(plugin.version, '0.2.8');
  assert.match(plugin.description, /\/pod-harness:task/);
  const market = JSON.parse(fs.readFileSync(path.join(pluginRoot, '..', '..', '.claude-plugin', 'marketplace.json'), 'utf8'));
  assert.match(market.plugins.find((p) => p.name === 'pod-harness').description, /task/i);
});

test('task prints the summary before the dialog, and passes on the developer\'s words for a blocked task', () => {
  const text = skill('task');
  assert.match(text, /Print `summary` exactly as given: it is markdown\./);
  assert.ok(text.indexOf('Print `summary`') < text.indexOf('question dialog: `header`'));
  assert.match(text, /There are two or three options/);
  assert.match(text, /An option that is not offered is never sent\./);
  assert.match(text, /answer <id> needs_you change "@<full path of the note>"/);
  assert.match(text, /If words follow the task id, they are the developer's answer/);
  assert.match(text, /At any other question, raise the dialog as usual./);
  assert.equal(text.includes('the three `options`'), false);
});

test('resume passes the developer\'s words on, and a blocked task waits for an answer', () => {
  const text = skill('resume');
  assert.equal(text.includes('cannot be started again'), false);
  assert.match(text, /any words the developer gave after the id/);
  assert.match(text, /restarts the stage that stopped/);
});

test('setup says when a permission rule starts to hold, and shows only the globs that match', () => {
  assert.match(setupStep(7), /A rule in your user settings holds at once\. A rule in a project settings file that did not exist before holds from the next session\./);
  assert.match(setupStep(7), /If rules that already exist allow every proven command, say so in one line and offer none\./);
  assert.match(setupStep(8), /only the globs that match at least one file/);
  assert.match(setupStep(8), /how many globs match nothing/);
  assert.equal(skill('setup').includes('open point'), false);
});

test('the README says how a task asks when it cannot go on', () => {
  const text = read('README.md');
  assert.match(text, /This is version 0\.2\.8/);
  assert.match(text, /\*\*Loops\.\*\*[^\n]*A check the Tester cannot run here is not a failure: it is listed as "Not run here" and shown at the review\./);
  assert.match(text, /\*\*Needs you\.\*\*[^\n]*Its closing lines list the answers it takes, and your words can pick one\./);
  assert.match(text, /\*\*Your pod's skill for work items\.\*\*[^\n]*`"intake": \["<plugin>:<skill>"\]`[^\n]*Manual and Accept edits[^\n]*one line[^\n]*writes nothing to the tracker[^\n]*A base that names it needs pod-harness 0\.2\.6 or later on every member's machine\./);
  assert.match(text, /\*\*A review that waits for you\.\*\*[^\n]*asks at once[^\n]*no plain Continue[^\n]*what you left open since your last answer/);
  assert.match(text, /The first step of a task says which mode the harness read\. If no mode is known yet, the step after its first agent says it\./);
  assert.match(text, /Manual and Accept edits: every checkpoint your pod uses is asked\./);
  assert.match(text, /the Orchestrator, a Build agent or the Reviewer needs a decision, Build changed nothing, or a loop is used up\./);
  assert.match(text, /In a session with no pod-harness task it only notes the session's permission mode, in a small file for each session under `~\/\.pod-harness\/modes`, removed after seven days unused\./);
  assert.match(text, /It reads the harness home from the environment Claude Code started in\. A test home given only on the commands, with `POD_HARNESS_HOME`, is not followed: every checkpoint of such a task is asked\./);
  assert.match(text, /goes back to Build twice\. After that the task asks you/);
  assert.match(text, /fresh set of rounds\. A Build round that changes no file since the tests passed does not run them again; a file that git ignores does not count\./);
  assert.ok(skill('task').includes('The hook does not follow a test home: the mode is then not read, and every checkpoint is asked.'));
  assert.match(text, /\*\*What you decided\.\*\*[^\n]*None asks again what you answered, and none decides what you left open\.[^\n]*once for each work order/);
  assert.match(text, /\*\*A loop that stops changing\.\*\*[^\n]*changes nothing[^\n]*always shown[^\n]*never decided by an agent/);
  assert.match(text, /Needs you/);
  assert.match(text, /Agents take the permission mode of your session\. The harness sets none of its own\./);
  assert.match(text, /questions and notes/i);
  assert.equal(text.includes('cannot be started again'), false);
  assert.match(text, /Four more checkpoints always exist/);
});

test('task waits for agents to finish, not to start, and handles a wait it cannot time', () => {
  const text = skill('task');
  assert.match(text, /has finished, not only started/);
  assert.match(text, /`wait`[^\n]*`message`/);
  assert.match(text, /after a minute/);
});

test('task passes a change note in a form both shells accept, and quotes a name', () => {
  const text = skill('task');
  assert.ok(text.includes('"@<full path of the note>"'));
  assert.ok(text.includes('--name "<short name>"'));
  assert.match(text, /`dir`/);
  assert.ok(skill('setup').includes('"@<file>"'));
});

test('setup records only the command that does not run, as the developer\'s choice', () => {
  const step = setupStep(6);
  assert.match(step, /"not-here"/);
  assert.equal(step.includes('"proof":{"build":"not-run","test":"not-run"'), false);
  assert.match(step, /only the command that does not run/);
});
