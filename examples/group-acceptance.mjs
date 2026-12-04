import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  at, compatibility, directory, groupPlan, keyPair, keyReceipt, observation, packageDocuments, roster,
} from './fixture.mjs';

// 值班员视角的成组兼容试验端到端脚本：全部通过 cli/bench.mjs 子进程办理，
// 覆盖组安排、分开预装、按各自时间收录回证、共同确认、出处核查与失败整组收尾。
const entry = fileURLToPath(new URL('../cli/bench.mjs', import.meta.url));

directory((location) => {
  const file = join(location, 'group-bench.sqlite');
  const run = (action, actor, args, data, exit = 0) => {
    const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', entry, file, action, actor, ...args], {
      input: data === undefined ? '' : JSON.stringify(data), encoding: 'utf8',
    });
    assert.equal(result.status, exit, result.stderr);
    return JSON.parse(exit === 0 ? result.stdout : result.stderr);
  };
  const put = (id, actor, seconds, action, exit = 0) => {
    const result = run('submit', actor, [at(seconds), id, '-'], action, exit);
    return exit === 0 ? result.answer : result;
  };
  const view = (actor, seconds, name, args) =>
    run('query', actor, [at(seconds), '-'], { view: name, args });
  const cli = (action, actor, args = []) => run(action, actor, args, undefined, 0);

  run('init', 'admin', [at(0), 'init', '-'], roster());
  const keys = Object.fromEntries(
    ['supplier', 'inspector', 'bench-a', 'bench-b', 'bench-c'].map((id) => [id, keyPair(id + '-key')]));
  for (const [id, key] of Object.entries(keys)) {
    put(key.id, 'admin', 1, keyReceipt(id.startsWith('bench-') ? 'station' : id, key));
  }
  for (const id of ['bench-a', 'bench-b', 'bench-c']) {
    put(id, 'planner', 2, { kind: 'enroll-station', pool: 'east', label: '成对模拟端 ' + id, key: keys[id].id });
  }

  // 两份材料的独立检验证各自携带相容范围，且双向覆盖对方版本。
  const pkgA = packageDocuments('rel-ga', 3, keys.supplier, keys.inspector,
    { report: { compatibility: compatibility(0, 6) } });
  const pkgB = packageDocuments('rel-gb', 4, keys.supplier, keys.inspector,
    { report: { compatibility: compatibility(2, 7) } });
  const relA = put('rel-ga', 'admin', 8, pkgA.action);
  const relB = put('rel-gb', 'admin', 9, pkgB.action);

  const work = put('group-work', 'planner', 10, groupPlan('pair', [relA.id, relB.id]));
  assert.equal(work.id, 'group-work');
  assert.equal(work.groups[0].state, 'declared');
  const approval = put('approve-group', 'controller', 11,
    { kind: 'approve-plan', plan: work.id, fingerprint: work.fingerprint, note: '核准成对配置组合' });
  assert.equal(approval.state, 'approved');
  assert.equal(approval.groups[0].state, 'declared');

  // 两台分开预装各自适用的材料。
  put('stage-g-a', 'operator', 20,
    { kind: 'stage', plan: work.id, station: 'bench-a', group: 'pair', files: pkgA.files });
  put('stage-g-b', 'operator', 20,
    { kind: 'stage', plan: work.id, station: 'bench-b', group: 'pair', files: pkgB.files });
  const started = put('start-group', 'operator', 21, {
    kind: 'start-group', plan: work.id, group: 'pair',
    stages: { 'bench-a': 'stage-g-a', 'bench-b': 'stage-g-b' },
    note: '双方核准组合与恢复依据齐备，成组开始',
  });
  assert.equal(started.state, 'running');
  assert.equal(started.members.length, 2);
  const memberA = started.members.find((row) => row.station === 'bench-a');
  const memberB = started.members.find((row) => row.station === 'bench-b');
  assert.equal(memberA.trial, started.id, '两台共享同一次组试验标识');
  assert.equal(memberB.trial, started.id);
  assert.notEqual(memberA.nonce, memberB.nonce, '每台回证仍绑定各自启动摘要');

  // A 端先收齐三种回证。
  put('ga-obs-loss', 'operator', 22,
    observation(keys['bench-a'], memberA, relA.id, 'loss', 22, { value: 2 }));
  put('ga-obs-profile', 'operator', 23,
    observation(keys['bench-a'], memberA, relA.id, 'profile', 22,
      { manifest: relA.manifest, isolated: true }));
  put('ga-obs-latency', 'operator', 24,
    observation(keys['bench-a'], memberA, relA.id, 'latency', 23, { value: 17 }));
  const mid = view('operator', 24, 'group', { plan: work.id, group: 'pair' });
  const rowA = mid.members.find((row) => row.station === 'bench-a');
  const rowB = mid.members.find((row) => row.station === 'bench-b');
  assert.deepEqual(rowA.trial.missing, []);
  assert.deepEqual(rowA.trial.failed, []);
  assert.deepEqual(rowB.trial.missing.sort(), ['latency', 'loss', 'profile']);
  assert.equal(view('operator', 24, 'station', { station: 'bench-a' }).floor, 0,
    '一方证据充分不得提前提高版本下限');

  // 成组台架的单台确认与提前的组确认都必须被拒绝。
  const alone = put('confirm-a-alone', 'controller', 25,
    { kind: 'confirm', station: 'bench-a', trial: memberA.trial, nonce: memberA.nonce, note: '抢跑' }, 1);
  assert.equal(alone.code, 'group_confirmation_required');
  const early = put('confirm-group-early', 'controller', 25,
    { kind: 'confirm-group', plan: work.id, group: 'pair', trial: started.id, nonce: started.nonce, note: '抢跑' }, 1);
  assert.equal(early.code, 'confirmation_evidence');

  // B 端按自己的时间收齐回证。
  put('gb-obs-loss', 'operator', 25,
    observation(keys['bench-b'], memberB, relB.id, 'loss', 25, { value: 1 }));
  put('gb-obs-profile', 'operator', 26,
    observation(keys['bench-b'], memberB, relB.id, 'profile', 25,
      { manifest: relB.manifest, isolated: true }));
  put('gb-obs-latency', 'operator', 27,
    observation(keys['bench-b'], memberB, relB.id, 'latency', 26, { value: 20 }));

  const confirmed = put('confirm-group', 'controller', 28,
    { kind: 'confirm-group', plan: work.id, group: 'pair', trial: started.id, nonce: started.nonce,
      note: '核对双方实际运行配置属于同一次试验，共同确认' });
  assert.equal(confirmed.state, 'confirmed');
  assert.deepEqual(confirmed.members.map((row) => [row.station, row.floor]), [['bench-a', 3], ['bench-b', 4]]);
  assert.equal(view('operator', 28, 'station', { station: 'bench-a' }).floor, 3);
  assert.equal(view('operator', 28, 'station', { station: 'bench-b' }).floor, 4);

  const groupView = view('operator', 28, 'group', { plan: work.id, group: 'pair' });
  assert.equal(groupView.state, 'confirmed');
  assert.equal(groupView.sameTrial, true);
  assert.equal(groupView.combination.compatible, true);
  const proof = view('operator', 28, 'group-proof', { plan: work.id, group: 'pair' });
  assert.equal(proof.verified, true);
  assert.equal(proof.sameTrial, true);
  const sourceRequests = proof.members.flatMap((member) => member.observed.map((row) => row.source.request)).sort();
  assert.deepEqual(sourceRequests, [
    'ga-obs-latency', 'ga-obs-loss', 'ga-obs-profile',
    'gb-obs-latency', 'gb-obs-loss', 'gb-obs-profile',
  ].sort());
  for (const member of proof.members) {
    assert.ok(member.observed.every((row) => row.source.fingerprint.length === 64));
  }
  const evidence = view('audit', 28, 'release-evidence', { release: relA.id });
  assert.deepEqual(evidence.compatibility, { peerFamily: 'link-bench', min: 0, max: 6 });
  const inspect = cli('inspect', 'audit');
  assert.equal(inspect.status, 'consistent', JSON.stringify(inspect.issues));
  const audit = cli('audit', 'audit');
  assert.equal(audit.status, 'verified');
  const events = cli('events', 'audit', ['0', '120']);
  for (const request of sourceRequests) {
    assert.ok(events.items.some((row) => row.request === request && row.kind === 'observe'),
      '回证请求 ' + request + ' 应能在原流水查到出处');
  }

  // 第二组演练失败收尾：A 端时延越限，整组收敛到相容的已确认恢复槽。
  const pkgC = packageDocuments('rel-gc', 7, keys.supplier, keys.inspector,
    { report: { compatibility: compatibility(4, 8) } });
  const pkgD = packageDocuments('rel-gd', 8, keys.supplier, keys.inspector,
    { report: { compatibility: compatibility(5, 9) } });
  const relC = put('rel-gc', 'admin', 30, pkgC.action);
  const relD = put('rel-gd', 'admin', 31, pkgD.action);
  const failWork = put('group-fail', 'planner', 32,
    groupPlan('pair2', [relC.id, relD.id], { starts: at(32), ends: at(500) }));
  put('approve-fail', 'controller', 33,
    { kind: 'approve-plan', plan: failWork.id, fingerprint: failWork.fingerprint, note: '失败收尾演练' });
  put('stage-fa', 'operator', 34,
    { kind: 'stage', plan: failWork.id, station: 'bench-a', group: 'pair2', files: pkgC.files });
  put('stage-fb', 'operator', 34,
    { kind: 'stage', plan: failWork.id, station: 'bench-b', group: 'pair2', files: pkgD.files });
  const failStart = put('start-fail', 'operator', 35, {
    kind: 'start-group', plan: failWork.id, group: 'pair2',
    stages: { 'bench-a': 'stage-fa', 'bench-b': 'stage-fb' }, note: '等待失败观察',
  });
  const failMemberA = failStart.members.find((row) => row.station === 'bench-a');
  const failed = put('fail-a-latency', 'operator', 36,
    observation(keys['bench-a'], failMemberA, relC.id, 'latency', 36, { value: 99 }));
  assert.equal(failed.passed, false);
  assert.equal(failed.recovery.groupState, 'converged');
  assert.deepEqual(failed.group.members.map((row) => [row.station, row.status]),
    [['bench-a', 'rolled-back'], ['bench-b', 'rolled-back']]);
  const failView = view('controller', 37, 'group', { plan: failWork.id, group: 'pair2' });
  assert.equal(failView.state, 'converged');
  assert.equal(failView.outcome.cause.code, 'health-failed');
  assert.equal(failView.outcome.recovery.compatible, true);
  assert.deepEqual(failView.outcome.recovery.pair.map((row) => [row.station, row.version]),
    [['bench-a', 3], ['bench-b', 4]], '恢复材料是上一组共同确认的相容版本');
  assert.equal(view('audit', 37, 'station', { station: 'bench-a' }).floor, 3, '失败收敛不抬高下限');
  assert.equal(view('audit', 37, 'station', { station: 'bench-b' }).floor, 4);
  const inspectFinal = cli('inspect', 'audit');
  assert.equal(inspectFinal.status, 'consistent', JSON.stringify(inspectFinal.issues));

  console.log(JSON.stringify({
    groupConfirmed: confirmed.state,
    floors: confirmed.members.map((row) => row.floor),
    tracedReceipts: sourceRequests.length,
    failureConverged: failView.state,
    recoveryVersions: failView.outcome.recovery.pair.map((row) => row.version),
    inspect: inspectFinal.status,
    auditSeq: audit.seq,
  }));
});
