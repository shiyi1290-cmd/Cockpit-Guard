'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { candidates, parsePins, infer } = require('./overlay-repair.cjs');
const { stage } = require('./overlay.cjs');

const base = '  async () => runUpdaterCheck(),\n';
const upstream = '  async () => runUpdaterCheck(runtimeInfo),\n';
const guard = '  async () => runPromptCheck(),\n';
const merged = '  async () => runPromptCheck(runtimeInfo),\n';

test('splice preserves Guard naming, runtime arguments, and delayed route publication', () => {
  assert.deepEqual(candidates(base, upstream, guard), [merged]);
  const old = '    commit();\n';
  const next = '    let source = select();\n    defer(commit);\n';
  const added = '    recheck_service_member().await?;\n';
  assert.ok(candidates(old, next, added+old).includes(added+next));
  assert.deepEqual(candidates('    oldDependency,\n', '', '    runPromptCheck,\n    oldDependency,\n'),
    ['    runPromptCheck,\n']);
  assert.deepEqual(candidates('return 0;\n','return 1;\n','return 2;\n'), []);
});

test('reject malformed pins, excessive decisions and arbitrary code', () => {
  assert.deepEqual(parsePins(), {});
  for (const s of ['null', '[]', '{"1":"hello"}', '{"__proto__":"x"}', '{"x":"process.exit()"}'])
    assert.throws(() => parsePins(s), /Invalid repair/);
  const tooMany = Object.fromEntries(Array.from({length:9}, (_, i) => [String(i).repeat(64),'a'.repeat(64)]));
  assert.throws(() => parsePins(JSON.stringify(tooMany)), /Invalid repair/);
});

test('real Git conflict: plan once, replay the same tree, fail closed on declined or altered choices', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-repair-'));
  const repo = path.join(root, 'upstream');
  fs.mkdirSync(repo);
  const git = (...args) => execFileSync('git', ['-c','core.autocrlf=false','-c','user.name=ci',
    '-c','user.email=ci@example.invalid', ...args], { cwd:repo, encoding:'utf8' });
  const put = (file, value) => {
    const full = path.join(repo, file);
    fs.mkdirSync(path.dirname(full), {recursive:true});
    fs.writeFileSync(full, value);
  };
  const src = 'src/App.tsx', feature = 'src-tauri/src/modules/codex_quality_guard/mod.rs';
  const context = 'const runPromptCheck = (runtime?: Runtime) =>\n' +
    '  isWindowsPlatform() ? checkOverlay(currentVersion) : runUpdaterCheck(runtime);\n' +
    'const runtimeInfo = await loadUpdateRuntimeInfo();\nconst prompts = [\n';
  const release = (version, line, eol = '\n', header = '') => {
    put('package.json', JSON.stringify({version}));
    put('src-tauri/tauri.conf.json', JSON.stringify({version,identifier:'com.jlcodes.cockpit-tools'}));
    put(src, (header + context + line + '];\n').replaceAll('\n', eol));
    git('add','.');
    git('commit','-qm',version);
    git('tag','v'+version);
    return {tag:'v'+version,commit:git('rev-parse','HEAD').trim()};
  };
  git('init','-q');
  const input = { base:release('1.6.3', base), patch:path.join(root,'guard.patch') };
  put(src, context+guard+'];\n');
  put(feature, '// Guard\n');
  git('add','.');
  fs.writeFileSync(input.patch,git('diff','--cached','--full-index'));
  git('restore','--staged','--worktree','--',src,feature);
  const target = release('1.6.5', upstream);
  let count = 0;
  const run = (cfg, candidate = target) => stage(input, candidate, path.join(root,'run'+(++count)),repo,cfg);
  const pins = {};
  const tree = run({ pins:{}, used:pins, decide: tasks => {
    assert.equal(tasks.length,1);
    assert.deepEqual(tasks[0].choices,[merged]);
    if (process.env.GUARD_AI_SMOKE !== 'true') return [1];
    // One model load covers ranking, abstention, and order-sensitive edits.
    const settings = {
      name:'src/options.ts', before:'function options() {\n', after:'}\n',
      base:'  return { timeout: 60, auto: true };\n',
      upstream:'  return { timeout: 120, auto: true };\n',
      guard:'  return { timeout: 60, auto: false };\n',
    };
    const routing = {
      name:'src/route.rs', before:'fn next() -> Result<()> {\n', after:'    Ok(())\n}\n',
      base:'    commit();\n', upstream:'    rotate();\n', guard:'    check_member()?;\n    commit();\n',
      choices:['    rotate();\n    check_member()?;\n', '    check_member()?;\n    rotate();\n'],
    };
    const answers = infer([
      tasks[0],
      { ...tasks[0], choices: [upstream, merged] },
      { ...tasks[0], choices: [upstream, guard] },
      { ...settings, choices: [settings.base, '  return { timeout: 120, auto: false };\n'] },
      routing,
      { ...settings, choices: ['  return { timeout: 30, auto: false };\n', settings.upstream] },
    ]);
    assert.deepEqual(answers, [1, 2, 0, 2, 2, 0], 'Keep both edits in order, or decline');
    return [answers[0]];
  }});
  assert.equal(fs.readFileSync(path.join(root,'run1',src),'utf8'),context+merged+'];\n');
  assert.equal(Object.keys(pins).length,1);
  const replay = {};
  assert.equal(run({pins:parsePins(JSON.stringify(pins)),used:replay}, {...target,tree}),tree);
  assert.deepEqual(replay,pins);
  assert.throws(() => run({pins:{},used:{}}), /Unpinned/);
  assert.throws(() => run({pins:{},used:{},decide:()=>[0]}), /declined/);
  assert.throws(() => run({pins:{},used:{},decide:()=>['return 1;']}), /invalid choice/);
  assert.throws(() => run({pins:{[Object.keys(pins)[0]]:'f'.repeat(64)},used:{}}), /pin mismatch/);
  assert.throws(() => run({pins,used:{}}, {...target,tree:'b'.repeat(40)}), /tree mismatch/);
  // v1.6.6 moved an otherwise unchanged settings block and converted the
  // entire file to CRLF. A deterministic merge must not invoke inference.
  const header = '// split the settings panels\n';
  const moved = release('1.6.6', base, '\r\n', header);
  const noAI = { pins:{}, used:{}, decide:() => assert.fail('Unexpected model call') };
  const movedTree = run(noAI, moved);
  assert.deepEqual(noAI.used, {});
  const readResult = () => fs.readFileSync(path.join(root, 'run'+count, src), 'utf8');
  assert.equal(readResult(), (header + context + guard + '];\n').replaceAll('\n', '\r\n'));
  assert.equal(run({pins:{},used:{}}, {...moved, tree:movedTree}), movedTree);

  // A genuine conflicting edit underneath the EOL change must still be
  // reviewed, and a refusal must still stop publication.
  const edited = release('1.6.7', upstream, '\r\n');
  assert.throws(() => run({pins:{},used:{},decide:()=>[0]}, edited), /declined/);
  assert.equal(typeof run({pins:{},used:{},decide:()=>[1]}, edited), 'string');
  assert.equal(readResult(), (context + merged + '];\n').replaceAll('\n', '\r\n'));
  assert.equal(git('status','--short'),'');
});
