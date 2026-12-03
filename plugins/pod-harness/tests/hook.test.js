'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pluginRoot, tempDir, tempHome } = require('./helpers');
const { createTask, readMode, readLastMode, registerSession, writeState, readState } = require('../scripts/lib/taskstore.js');

const HOOK = path.join(pluginRoot, 'scripts', 'hook.js');

// Runs hook.js as Claude Code does: one JSON document on stdin.
function hook(h, input) {
  const r = spawnSync(process.execPath, [HOOK], { input: typeof input === 'string' ? input : JSON.stringify(input), env: { ...process.env, ...h.env }, encoding: 'utf8' });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}
const QUIET = { code: 0, stdout: '', stderr: '' };

// A running task registered for the session "sess-1".
function running(change = {}) {
  const h = tempHome();
  const dir = path.join(tempDir(), '424242');
  createTask(dir, { id: '424242', pod: 'example', stage: 'build', step: 'waiting', ...change });
  registerSession(h.env, 'sess-1', dir);
  return { h, dir };
}
const event = (name, extra = {}) => ({ session_id: 'sess-1', hook_event_name: name, cwd: 'C:/x', permission_mode: 'acceptEdits', ...extra });
const files = (dir) => fs.readdirSync(dir).sort();

test('a session with no task: exit 0, no output, and only the last mode of the session is noted', () => {
  const h = tempHome();
  assert.deepEqual(hook(h, event('UserPromptSubmit', { prompt: 'hello' })), QUIET);
  assert.deepEqual(files(h.dir), ['modes']);
  assert.deepEqual(hook(h, event('SessionStart', { source: 'compact' })), QUIET);
  assert.deepEqual(files(h.dir), ['modes']);
});

test('stdin that is not JSON: exit 0, no output', () => {
  const { h, dir } = running();
  for (const input of ['', 'not json', '[1,2]', 'null', '{"session_id":7}', '{"session_id":"../../x","permission_mode":"auto"}']) {
    assert.deepEqual(hook(h, input), QUIET, input);
  }
  assert.deepEqual(files(dir), ['state.json']);
});

test('a user prompt records the mode for the session\'s task', () => {
  const { h, dir } = running();
  assert.deepEqual(hook(h, event('UserPromptSubmit', { prompt: 'continue' })), QUIET);
  const mode = readMode(dir);
  assert.deepEqual([mode.value, mode.event, mode.session], ['acceptEdits', 'UserPromptSubmit', 'sess-1']);
  assert.ok(Math.abs(Date.now() - new Date(mode.at)) < 60000);
});

test('an agent dispatch and an agent finishing record the mode too', () => {
  const { h, dir } = running();
  hook(h, event('PreToolUse', { tool_name: 'Agent', permission_mode: 'auto' }));
  assert.deepEqual([readMode(dir).value, readMode(dir).event], ['auto', 'PreToolUse']);
  hook(h, event('SubagentStop', { permission_mode: 'bypassPermissions' }));
  assert.deepEqual([readMode(dir).value, readMode(dir).event], ['bypassPermissions', 'SubagentStop']);
});

test('an event without permission_mode writes nothing', () => {
  const { h, dir } = running();
  assert.deepEqual(hook(h, { session_id: 'sess-1', hook_event_name: 'PreToolUse', tool_name: 'Agent' }), QUIET);
  assert.deepEqual(hook(h, event('PreToolUse', { permission_mode: 7 })), QUIET);
  assert.deepEqual(hook(h, event('Stop')), QUIET, 'an event the hook is not for');
  assert.deepEqual(files(dir), ['state.json']);
});

test('the hook never changes state.json', () => {
  const { h, dir } = running();
  const before = fs.readFileSync(path.join(dir, 'state.json'));
  for (const name of ['UserPromptSubmit', 'PreToolUse', 'SubagentStop']) hook(h, event(name));
  hook(h, event('SessionStart', { source: 'compact' }));
  assert.equal(readMode(dir).value, 'acceptEdits', 'the hook ran and recorded the mode');
  assert.deepEqual(fs.readFileSync(path.join(dir, 'state.json')), before);
});

test('a finished task is left alone', () => {
  for (const status of ['done', 'blocked', 'stopped']) {
    const { h, dir } = running();
    writeState(dir, { ...readState(dir), status });
    assert.deepEqual(hook(h, event('UserPromptSubmit')), QUIET, status);
    assert.deepEqual(hook(h, event('SessionStart', { source: 'compact' })), QUIET, status);
    assert.deepEqual(files(dir), ['state.json'], status);
  }
});

// A parked task waits for the developer. The mode must still be recorded, or it would never be asked in the
// session that parked it.
test('a task that waits as blocked with a question still has its mode recorded, and is named after a compaction', () => {
  const { h, dir } = running();
  writeState(dir, { ...readState(dir), status: 'blocked', asking: { checkpoint: 'needs_you', parked: true } });
  assert.deepEqual(hook(h, event('UserPromptSubmit', { permission_mode: 'default' })), QUIET);
  assert.deepEqual([readMode(dir).value, readMode(dir).event], ['default', 'UserPromptSubmit']);
  const r = hook(h, event('SessionStart', { source: 'compact' }));
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /^pod-harness task 424242 is at stage build\./);
});

test('a registered folder with no readable task is left alone', () => {
  const { h, dir } = running();
  fs.writeFileSync(path.join(dir, 'state.json'), '{ broken');
  assert.deepEqual(hook(h, event('UserPromptSubmit')), QUIET);
  assert.deepEqual(files(dir), ['state.json']);
});

test('after compaction the stage line is printed as additionalContext, and nothing else', () => {
  const { h, dir } = running();
  const r = hook(h, event('SessionStart', { source: 'compact' }));
  assert.deepEqual([r.code, r.stderr], [0, '']);
  assert.deepEqual(JSON.parse(r.stdout), { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'pod-harness task 424242 is at stage build. Continue with /pod-harness:resume 424242.' } });
  assert.deepEqual(hook(h, event('SessionStart', { source: 'startup' })), QUIET, 'only after compaction');
  assert.deepEqual(files(dir), ['state.json'], 'SessionStart records no mode');
});

test('hooks.json names the four events and calls hook.js through the plugin root', () => {
  const config = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'hooks', 'hooks.json'), 'utf8'));
  assert.equal(typeof config.description, 'string');
  assert.deepEqual(Object.keys(config.hooks).sort(), ['PreToolUse', 'SessionStart', 'SubagentStop', 'UserPromptSubmit']);
  for (const [name, groups] of Object.entries(config.hooks)) {
    assert.equal(groups.length, 1, name);
    const [handler] = groups[0].hooks;
    assert.deepEqual([groups[0].hooks.length, handler.type, handler.command, handler.args], [1, 'command', 'node', ['${CLAUDE_PLUGIN_ROOT}/scripts/hook.js']], name);
  }
  assert.equal(config.hooks.SessionStart[0].matcher, 'compact');
  assert.ok(new RegExp(`^(${config.hooks.PreToolUse[0].matcher})$`).test('Agent'));
  assert.equal(new RegExp(`^(${config.hooks.PreToolUse[0].matcher})$`).test('Bash'), false);
  for (const name of ['UserPromptSubmit', 'SubagentStop']) assert.equal(config.hooks[name][0].matcher, undefined, name);
});

test('a hook that cannot load its own code still exits 0 and prints nothing', () => {
  const dir = tempDir();
  fs.copyFileSync(HOOK, path.join(dir, 'hook.js')); // without scripts/lib beside it
  const r = spawnSync(process.execPath, [path.join(dir, 'hook.js')], { input: JSON.stringify(event('UserPromptSubmit')), encoding: 'utf8' });
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', '']);
});

// ---- the last mode of a session, for a task that starts later (0.2.5)

test('a prompt notes the session\'s mode in the harness home, with or without a task', () => {
  const h = tempHome();
  assert.deepEqual(hook(h, event('UserPromptSubmit', { permission_mode: 'auto' })), QUIET);
  const last = readLastMode(h.env, 'sess-1');
  assert.deepEqual([last.session, last.value], ['sess-1', 'auto']);
  assert.ok(Math.abs(Date.now() - new Date(last.at)) < 60000);
  const r = running();
  hook(r.h, event('UserPromptSubmit', { permission_mode: 'default' }));
  assert.deepEqual([readLastMode(r.h.env, 'sess-1').value, readMode(r.dir).value], ['default', 'default']);
});

test('only a prompt notes the last mode', () => {
  const h = tempHome();
  hook(h, event('PreToolUse', { tool_name: 'Agent' }));
  hook(h, event('SubagentStop'));
  hook(h, { session_id: 'sess-1', hook_event_name: 'UserPromptSubmit' });
  hook(h, { session_id: '../../x', hook_event_name: 'UserPromptSubmit', permission_mode: 'auto' });
  assert.deepEqual(files(h.dir), []);
});

test('a last mode that cannot be written does not stop the record of the task', () => {
  const { h, dir } = running();
  fs.mkdirSync(path.join(h.dir, 'modes', 'sess-1.json'), { recursive: true }); // a folder in the note's place: the write fails
  assert.deepEqual(hook(h, event('UserPromptSubmit', { permission_mode: 'auto' })), QUIET);
  assert.equal((readMode(dir) || {}).value, 'auto');
});

test('a prompt in another session does not replace this session\'s note', () => {
  const h = tempHome();
  hook(h, event('UserPromptSubmit', { permission_mode: 'auto' }));
  hook(h, event('UserPromptSubmit', { session_id: 'sess-2', permission_mode: 'bypassPermissions' }));
  assert.deepEqual([readLastMode(h.env, 'sess-1').value, readLastMode(h.env, 'sess-2').value], ['auto', 'bypassPermissions']);
});

test('the hook creates no harness home', () => {
  const env = { POD_HARNESS_HOME: path.join(tempDir(), 'none') };
  assert.deepEqual(hook({ env }, event('UserPromptSubmit')), QUIET);
  assert.equal(fs.existsSync(env.POD_HARNESS_HOME), false);
});
