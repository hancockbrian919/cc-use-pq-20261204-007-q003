import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  at, compatibility, confirmGroupMaterial, directory, groupPlan, keyPair, keyReceipt, observation,
  stageGroup, startGroupMaterial,
} from '../examples/fixture.mjs';
import { inspectState } from '../inspection/invariants.mjs';
import { query } from '../inspection/views.mjs';
import { stamp } from '../protocol/value.mjs';
import { Ledger } from '../storage/ledger.mjs';
import { setup } from './support.mjs';

function pairPackages(f, secondsA = 8, secondsB = 9, ranges = {
  a: compatibility(0, 6), b: compatibility(2, 7),
}) {
  const a = f.accept('rel-pair-a', 3, secondsA, { report: { compatibility: ranges.a } });
  const b = f.accept('rel-pair-b', 4, secondsB, { report: { compatibility: ranges.b } });
  return { a, b };
}

function proposePair(f, { id = 'gwork', a, b, seconds = 10, options = {} } = {}) {
  const material = groupPlan('pair', [a.id, b.id], { starts: at(20), ends: at(300), ...options });
  return f.put(id, 'planner', seconds, material);
}

function approvePair(f, work, seconds = 11, by = 'controller') {
  return f.put('approve-' + work.id, by, seconds, {
    kind: 'approve-plan', plan: work.id, fingerprint: work.fingerprint, note: '核准成组范围',
  });
}

function stagePair(f, work, a, b, seconds = 20, by = 'operator') {
  const stageA = 'stage-' + work.id + '-bench-a';
  const stageB = 'stage-' + work.id + '-bench-b';
  f.put(stageA, by, seconds, stageGroup(work.id, 'pair', 'bench-a', a.files));
  f.put(stageB, by, seconds, stageGroup(work.id, 'pair', 'bench-b', b.files));
  return { 'bench-a': stageA, 'bench-b': stageB };
}

function startPair(f, work, refs, seconds = 21, by = 'operator') {
  return f.put('start-' + work.id + '-pair', by, seconds,
    startGroupMaterial(work.id, 'pair', refs ?? {
      'bench-a': 'stage-' + work.id + '-bench-a',
      'bench-b': 'stage-' + work.id + '-bench-b',
    }));
}

test('compatibility ranges are independently signed and visible with the release evidence', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  const { a } = pairPackages(f);
  const evidence = f.view('release-evidence', { release: a.id }, 10);
  assert.deepEqual(evidence.compatibility, { peerFamily: 'link-bench', min: 0, max: 6 });
  const compat = f.view('compatibility', { releaseA: a.id, releaseB: 'rel-pair-b' }, 10);
  assert.equal(compat.compatible, true);
  assert.deepEqual(compat.ranges.map((row) => [row.min, row.max]), [[0, 6], [2, 7]]);
  // 检验证中的相容范围必须绑定同一台架族。
  const bad = f.packageFor('rel-bad-range', 5, {
    report: { compatibility: { peerFamily: 'other-family', range: { min: 0, max: 9 } } },
  });
  assert.throws(() => f.put('rel-bad-range', 'admin', 12, bad.action), { code: 'compatibility_family' });
  // 范围区间自身无效。
  const inverted = f.packageFor('rel-inverted', 6, {
    report: { compatibility: { range: { min: 9, max: 1 } } },
  });
  assert.throws(() => f.put('rel-inverted', 'admin', 13, inverted.action), { code: 'compatibility_range' });
});

test('group plans fingerprint the pair and each member must be a pilot with its own material', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  // 追加一台东台区台架作为非试点队列成员，满足试点数少于队列数的既有约束。
  const extra = keyPair('bench-f-key');
  f.put(extra.id, 'admin', 3, { ...keyReceipt('station', extra), starts: at(3) });
  f.put('bench-f', 'planner', 4, { kind: 'enroll-station', pool: 'east', label: '合成台架 bench-f', key: extra.id });
  const { a, b } = pairPackages(f);
  assert.throws(() => f.put('bad-group', 'planner', 10, groupPlan('pair', [a.id, b.id], {
    pilots: ['bench-a'], minimum: 1,
  })), { code: 'group_pilot' });
  assert.throws(() => f.put('bad-conc', 'planner', 10, groupPlan('pair', [a.id, b.id], {
    concurrent: 1,
  })), { code: 'group_concurrency' });
  assert.throws(() => f.put('bad-unknown', 'planner', 10, groupPlan('pair', [a.id, 'rel-missing'])),
    { code: 'release' });
  const twice = groupPlan('pair', [a.id, b.id]);
  twice.stations = ['bench-a', 'bench-b', 'bench-c', 'bench-f'];
  twice.pilots = ['bench-a', 'bench-b', 'bench-c'];
  twice.minimum = 2;
  twice.groups.push({ id: 'pair2', members: [
    { station: 'bench-a', release: a.id }, { station: 'bench-c', release: a.id }] });
  assert.throws(() => f.put('bad-twice', 'planner', 10, twice), { code: 'group_member' });
  const work = proposePair(f, { id: 'fpwork', a, b });
  assert.equal(work.groups[0].state, 'declared');
  // 批准指纹覆盖组范围：错误摘要不得通过独立批准。
  assert.throws(() => f.put('approve-wrong', 'controller', 11, {
    kind: 'approve-plan', plan: work.id, fingerprint: 'f'.repeat(64), note: 'x',
  }), { code: 'plan_fingerprint' });
  assert.equal(f.view('plan', { plan: work.id }, 12).status, 'proposed');
});

test('an incompatible certified combination cannot be approved or started as a group', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  const a = f.accept('rel-narrow-a', 3, 8, { report: { compatibility: compatibility(1, 2) } });
  const b = f.accept('rel-narrow-b', 4, 9, { report: { compatibility: compatibility(3, 5) } });
  const work = proposePair(f, { id: 'narrow', a, b });
  assert.throws(() => approvePair(f, work, 11), { code: 'compatibility_range' });
  assert.equal(f.view('plan', { plan: work.id }, 12).status, 'proposed');
  // 未获批准的工作单不能预装组内材料。
  assert.throws(() => stagePair(f, work, a, b, 13), { code: 'plan_scope' });
});

test('a paired group stages separately, collects evidence at each time, and confirms only together', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  const { a, b } = pairPackages(f);
  const work = proposePair(f, { a, b });
  approvePair(f, work);
  // 成组台架不能走不带 group 的原预装通道。
  assert.throws(() => f.put('legacy-stage-a', 'operator', 20, {
    kind: 'stage', plan: work.id, station: 'bench-a', files: a.files,
  }), { code: 'group_material_required' });
  const refs = stagePair(f, work, a, b);
  // 开始时必须引用两台各自的原预装请求号；凭据不符一律拒绝。
  assert.throws(() => startPair(f, work, {
    'bench-a': 'wrong-stage', 'bench-b': refs['bench-b'],
  }, 20), { code: 'group_stage' });
  const started = startPair(f, work, refs, 21);
  assert.equal(started.state, 'running');
  assert.equal(started.members.length, 2);
  assert.equal(new Set(started.members.map((m) => m.trial)).size, 1, '双方共享同一次组试验标识');
  const groupView = () => f.view('group', { plan: work.id, group: 'pair' }, 28, 'operator');
  assert.equal(groupView().sameTrial, true);
  const memberA = started.members.find((row) => row.station === 'bench-a');
  const memberB = started.members.find((row) => row.station === 'bench-b');
  const receipt = (request, who, seconds, key, member, release, channel, observed, body) =>
    f.put(request, who, seconds, observation(key, member, release, channel, observed, body));
  // A 端先按自己的现场时间收齐全部三种回证。
  receipt('ok-a-loss', 'operator', 22, f.known['bench-a'], memberA, a.id, 'loss', 22, { value: 2 });
  receipt('ok-a-profile', 'operator', 23, f.known['bench-a'], memberA, a.id, 'profile', 22,
    { manifest: a.manifest, isolated: true });
  receipt('ok-a-latency', 'operator', 24, f.known['bench-a'], memberA, a.id, 'latency', 23, { value: 17 });
  const mid = f.view('group', { plan: work.id, group: 'pair' }, 24);
  const rowA = mid.members.find((row) => row.station === 'bench-a');
  const rowB = mid.members.find((row) => row.station === 'bench-b');
  assert.deepEqual(rowA.trial.missing, []);
  assert.deepEqual(rowA.trial.failed, []);
  assert.deepEqual(rowB.trial.missing.sort(), ['latency', 'loss', 'profile']);
  // 一方证据充分不得提高该台架下限，也不得单独确认。
  assert.equal(f.view('station', { station: 'bench-a' }, 24).floor, 0);
  assert.throws(() => f.confirm(memberA, 25), { code: 'group_confirmation_required' });
  assert.throws(() => f.put('confirm-group-early', 'controller', 25,
    confirmGroupMaterial(work.id, 'pair', started.id, started.nonce)),
  { code: 'confirmation_evidence' });
  // B 端按自己的时间补齐三种回证。
  receipt('ok-b-loss', 'operator', 25, f.known['bench-b'], memberB, b.id, 'loss', 25, { value: 1 });
  receipt('ok-b-profile', 'operator', 26, f.known['bench-b'], memberB, b.id, 'profile', 25,
    { manifest: b.manifest, isolated: true });
  receipt('ok-b-latency', 'operator', 27, f.known['bench-b'], memberB, b.id, 'latency', 26, { value: 20 });
  // 双方证据齐备后由独立批准人以组为单位共同确认：两台下限分别提高到各自材料版本。
  const confirmed = f.put('confirm-group-pair', 'controller', 28,
    confirmGroupMaterial(work.id, 'pair', started.id, started.nonce, '双方实况属于同一次试验'));
  assert.equal(confirmed.state, 'confirmed');
  assert.deepEqual(confirmed.members.map((m) => [m.station, m.floor]),
    [['bench-a', 3], ['bench-b', 4]]);
  assert.equal(f.view('station', { station: 'bench-a' }, 28).floor, 3);
  assert.equal(f.view('station', { station: 'bench-b' }, 28).floor, 4);
  assert.equal(f.view('station', { station: 'bench-a' }, 28).trial, null);
  assert.equal(f.view('station', { station: 'bench-b' }, 28).trial, null);
  const after = f.view('group', { plan: work.id, group: 'pair' }, 28);
  assert.equal(after.state, 'confirmed');
  assert.equal(after.trial.confirmation.proof, confirmed.proof);
  assert.equal(inspectState(f.db.state(), 'audit').status, 'consistent');
  // 审计员可按台复核原试启槽位，组内材料与工作单主版本不同也能核通。
  const custodyA = f.view('slot-custody', { station: 'bench-a', slot: 'b' }, 28);
  const custodyB = f.view('slot-custody', { station: 'bench-b', slot: 'b' }, 28);
  assert.equal(custodyA.group, 'pair');
  assert.equal(custodyA.proof.status, 'confirmed');
  assert.equal(custodyB.release, b.id);
  // 组证据视图给出每项回证的出处（请求号、流水位置、签名资格与指纹）。
  const proof = f.view('group-proof', { plan: work.id, group: 'pair' }, 28, 'operator');
  assert.equal(proof.verified, true);
  assert.equal(proof.sameTrial, true);
  const sources = proof.members.flatMap((member) => member.observed.map((row) => row.source));
  assert.deepEqual(sources.map((row) => row.request).sort(),
    ['ok-a-latency', 'ok-a-loss', 'ok-a-profile', 'ok-b-latency', 'ok-b-loss', 'ok-b-profile'].sort());
  assert.ok(sources.every((row) => Number.isInteger(row.seq) && row.fingerprint.length === 64));
  const events = f.db.events('audit', 0, 120).items;
  for (const source of sources) {
    const event = events.find((row) => row.request === source.request);
    assert.ok(event, '每项回证请求都能在流水里查到出处');
    assert.equal(event.seq, source.seq);
  }
  const proofA = f.view('trial-proof', { plan: work.id, station: 'bench-b' }, 28);
  assert.equal(proofA.release, b.id);
  assert.equal(proofA.observed.length, 3);
  // 组已共同确认后才允许扩面；扩面后独立台架仍走原单台流程。
  assert.equal(f.expand(work, 29).state, 'expanded');
  const cStage = f.stage(work, 'bench-c', a, 30);
  assert.equal(cStage.group, undefined);
  const cTrial = f.activate(work, 'bench-c', 31);
  f.sample(cTrial, a, 32);
  f.confirm(cTrial, 35);
  assert.equal(f.view('station', { station: 'bench-c' }, 35).floor, 3);
  assert.equal(inspectState(f.db.state(), 'audit').status, 'consistent');
});

test('one side observation failure converges the whole unconfirmed group with compatible recovery', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  const { a, b } = pairPackages(f);
  const work = proposePair(f, { id: 'failwork', a, b });
  approvePair(f, work);
  const refs = stagePair(f, work, a, b);
  const started = startPair(f, work, refs, 21);
  const memberA = started.members.find((row) => row.station === 'bench-a');
  const failed = f.put('fail-a-loss', 'operator', 22,
    observation(f.known['bench-a'], memberA, a.id, 'loss', 22, { value: 11 }));
  assert.equal(failed.passed, false);
  assert.equal(failed.recovery.status, 'rolled-back');
  assert.equal(failed.recovery.boot, 'a');
  assert.equal(failed.recovery.groupState, 'converged');
  assert.deepEqual(failed.group.members.map((row) => [row.station, row.status, row.boot]),
    [['bench-a', 'rolled-back', 'a'], ['bench-b', 'rolled-back', 'a']]);
  const view = f.view('group', { plan: 'failwork', group: 'pair' }, 23);
  assert.equal(view.state, 'converged');
  assert.equal(view.outcome.cause.code, 'health-failed');
  assert.equal(view.recovery.compatible, true);
  assert.deepEqual(view.recovery.pair.map((row) => [row.station, row.release, row.version, row.trusted]),
    [['bench-a', null, 0, true], ['bench-b', null, 0, true]]);
  for (const station of ['bench-a', 'bench-b']) {
    const row = f.view('station', { station }, 23);
    assert.equal(row.trial, null);
    assert.equal(row.reservation, null);
    assert.equal(row.boot, 'a');
    assert.equal(row.floor, 0);
  }
  assert.throws(() => f.put('confirm-dead', 'controller', 24,
    confirmGroupMaterial('failwork', 'pair', started.id, started.nonce)), { code: 'group_state' });
  // 失败回证作为历史证据保留并可查出处。
  const proof = f.view('group-proof', { plan: 'failwork', group: 'pair' }, 24);
  const rowA = proof.members.find((row) => row.station === 'bench-a');
  assert.equal(rowA.observed.length, 1);
  assert.equal(rowA.observed[0].channel, 'loss');
  assert.equal(rowA.observed[0].confirmed, false);
  assert.equal(rowA.observed[0].source.request, 'fail-a-loss');
  assert.equal(inspectState(f.db.state(), 'audit').status, 'consistent');
  assert.equal(f.checkpoint().status, 'verified');
});

test('independent key withdrawal on one member converges the group and leaves no valid confirmation', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  const { a, b } = pairPackages(f);
  const work = proposePair(f, { id: 'withdraw-work', a, b });
  approvePair(f, work);
  const refs = stagePair(f, work, a, b);
  const started = startPair(f, work, refs, 21);
  const response = f.put('withdraw-a-key', 'admin', 23, {
    kind: 'withdraw-key', key: f.known['bench-a'].id, reason: '独立撤信测试',
  });
  const entry = response.stations.find((row) => row.id === 'bench-a');
  assert.deepEqual(entry.changes.map((row) => [row.station, row.status]),
    [['bench-a', 'rolled-back'], ['bench-b', 'rolled-back']]);
  const view = f.view('group', { plan: 'withdraw-work', group: 'pair' }, 24);
  assert.equal(view.state, 'converged');
  assert.equal(view.outcome.cause.code, 'key-withdrawn');
  assert.equal(f.view('station', { station: 'bench-a' }, 24).floor, 0);
  assert.equal(f.view('station', { station: 'bench-b' }, 24).floor, 0);
  assert.throws(() => f.put('confirm-after-withdraw', 'controller', 24,
    confirmGroupMaterial('withdraw-work', 'pair', started.id, started.nonce)), { code: 'group_state' });
  assert.equal(inspectState(f.db.state(), 'audit').status, 'consistent');
});

test('cancelling a staged group releases both positions as one unit', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  const { a, b } = pairPackages(f);
  const work = proposePair(f, { id: 'cancel-work', a, b });
  approvePair(f, work);
  stagePair(f, work, a, b);
  const result = f.put('cancel-group', 'controller', 22, {
    kind: 'cancel-plan', plan: work.id, reason: '班组调整，整组取消',
  });
  assert.deepEqual(result.outcomes.map((row) => [row.station, row.status]),
    [['bench-a', 'cancelled'], ['bench-b', 'cancelled']]);
  assert.equal(f.view('group', { plan: 'cancel-work', group: 'pair' }, 23).state, 'converged');
  assert.equal(f.view('pool-load', { pool: 'east' }, 23).occupied, 0);
  for (const station of ['bench-a', 'bench-b']) {
    const row = f.view('station', { station }, 23);
    assert.equal(row.reservation, null);
    assert.equal(row.slots.b, null);
    assert.equal(row.boot, 'a');
  }
  assert.equal(inspectState(f.db.state(), 'audit').status, 'consistent');
  assert.equal(f.checkpoint().status, 'verified');
});

test('when trusted recovery slots are not mutually compatible the whole group is blocked for field staff', (t) => {
  const f = setup();
  t.after(() => f.db.close());
  // 先让两台各自确认一对范围互不覆盖的旧版本，留下可信但不相容的恢复槽。
  const oldA = f.accept('rel-old-a', 2, 8, { report: { compatibility: compatibility(1, 2) } });
  const oldB = f.accept('rel-old-b', 3, 9, { report: { compatibility: compatibility(3, 5) } });
  const wa = f.propose('old-wa', oldA.id, 10, {
    stations: ['bench-a', 'bench-c'], pilots: ['bench-a'], minimum: 1, concurrent: 1,
  });
  f.approve(wa, 11);
  f.stage(wa, 'bench-a', oldA, 20);
  const ta = f.activate(wa, 'bench-a', 21);
  f.sample(ta, oldA, 22);
  f.confirm(ta, 25);
  const wb = f.propose('old-wb', oldB.id, 26, {
    stations: ['bench-b', 'bench-c'], pilots: ['bench-b'], minimum: 1, concurrent: 1, starts: at(27), ends: at(400),
  });
  f.approve(wb, 27);
  f.stage(wb, 'bench-b', oldB, 28);
  const tb = f.activate(wb, 'bench-b', 29);
  f.sample(tb, oldB, 30);
  f.confirm(tb, 33);
  assert.equal(f.view('station', { station: 'bench-a' }, 34).floor, 2);
  assert.equal(f.view('station', { station: 'bench-b' }, 34).floor, 3);
  // 新组材料彼此相容且版本高于各自下限。
  const a = f.accept('rel-new-a', 5, 34, { report: { compatibility: compatibility(4, 7) } });
  const b = f.accept('rel-new-b', 6, 35, { report: { compatibility: compatibility(5, 8) } });
  const work = proposePair(f, { id: 'block-work', a, b, seconds: 36, options: { starts: at(36), ends: at(600) } });
  approvePair(f, work, 37);
  const refs = stagePair(f, work, a, b, 38);
  const started = startPair(f, work, refs, 39);
  const memberA = started.members.find((row) => row.station === 'bench-a');
  const failed = f.put('block-fail', 'operator', 40,
    observation(f.known['bench-a'], memberA, a.id, 'latency', 40, { value: 99 }));
  assert.equal(failed.recovery.status, 'blocked');
  assert.equal(failed.recovery.boot, null);
  assert.equal(failed.recovery.groupState, 'blocked');
  const view = f.view('group', { plan: 'block-work', group: 'pair' }, 41);
  assert.equal(view.state, 'blocked');
  assert.equal(view.outcome.needsField, true);
  assert.equal(view.outcome.recovery.compatible, false);
  assert.deepEqual(view.outcome.recovery.pair.map((row) => [row.station, row.version, row.trusted]),
    [['bench-a', 2, true], ['bench-b', 3, true]]);
  for (const station of ['bench-a', 'bench-b']) {
    const row = f.view('station', { station }, 41);
    assert.equal(row.boot, null);
    assert.ok(row.blocked);
    assert.equal(row.blocked.cause, 'health-failed');
    assert.equal(row.blocked.note, 'latency');
  }
  assert.equal(inspectState(f.db.state(), 'audit').status, 'consistent');
  // 现场人员凭独立工厂凭据逐台恢复，版本下限保留；组的阻塞结论作为历史保留。
  const recA = f.put('field-rec-a', 'controller', 42, {
    kind: 'recover-factory', station: 'bench-a', proof: stamp('field-recovery-a'), reason: '现场核对后工厂恢复',
  });
  const recB = f.put('field-rec-b', 'controller', 43, {
    kind: 'recover-factory', station: 'bench-b', proof: stamp('field-recovery-b'), reason: '现场核对后工厂恢复',
  });
  assert.equal(recA.status, 'factory');
  assert.equal(recA.floor, 2);
  assert.equal(recB.floor, 3);
  assert.equal(f.view('group', { plan: 'block-work', group: 'pair' }, 44).state, 'blocked');
  assert.equal(inspectState(f.db.state(), 'audit').status, 'consistent');
  assert.equal(f.checkpoint().status, 'verified');
});

test('sweeping one member of an overdue group converges the whole pair', (t) => {
  const f = setup(':memory:', { roster: (r) => { r.families[0].sampleTimeout = 30; } });
  t.after(() => f.db.close());
  const { a, b } = pairPackages(f);
  const work = proposePair(f, {
    id: 'sweep-work', a, b, seconds: 10,
    options: { starts: at(20), ends: at(51) },
  });
  approvePair(f, work, 11);
  stagePair(f, work, a, b, 20);
  const started = startPair(f, work, undefined, 21);
  assert.equal(started.deadline ?? started.members[0].deadline, Date.parse(at(51)));
  // 不收录任何回证，到期后由值班员分页 sweep；一次处理整组。
  const scan = f.put('sweep-group', 'controller', 51, { kind: 'sweep', pool: 'east', note: '期末收尾', limit: 10 });
  assert.deepEqual(scan.outcomes.map((row) => [row.station, row.status]),
    [['bench-a', 'rolled-back'], ['bench-b', 'rolled-back']]);
  assert.equal(scan.next, null);
  assert.equal(f.view('group', { plan: 'sweep-work', group: 'pair' }, 51).state, 'converged');
  assert.equal(f.view('pool-load', { pool: 'east' }, 51).occupied, 0);
  assert.equal(inspectState(f.db.state(), 'audit').status, 'consistent');
  assert.equal(f.checkpoint().status, 'verified');
});

test('group events replay deterministically through export and restore at the independent anchor', (t) => {
  directory((path) => {
    const f = setup(join(path, 'group.sqlite'));
    const restored = new Ledger(':memory:');
    t.after(() => { f.db.close(); restored.close(); });
    const { a, b } = pairPackages(f);
    const work = proposePair(f, { id: 'archive-work', a, b });
    approvePair(f, work);
    const refs = stagePair(f, work, a, b);
    const started = startPair(f, work, refs, 21);
    const ma = started.members.find((row) => row.station === 'bench-a');
    const mb = started.members.find((row) => row.station === 'bench-b');
    f.put('arc-a-loss', 'operator', 22, observation(f.known['bench-a'], ma, a.id, 'loss', 22, { value: 2 }));
    f.put('arc-a-profile', 'operator', 23, observation(f.known['bench-a'], ma, a.id, 'profile', 22,
      { manifest: a.manifest, isolated: true }));
    f.put('arc-a-latency', 'operator', 24, observation(f.known['bench-a'], ma, a.id, 'latency', 23, { value: 17 }));
    f.put('arc-b-loss', 'operator', 25, observation(f.known['bench-b'], mb, b.id, 'loss', 25, { value: 1 }));
    f.put('arc-b-profile', 'operator', 26, observation(f.known['bench-b'], mb, b.id, 'profile', 25,
      { manifest: b.manifest, isolated: true }));
    f.put('arc-b-latency', 'operator', 27, observation(f.known['bench-b'], mb, b.id, 'latency', 26, { value: 20 }));
    const confirmed = f.put('arc-confirm', 'controller', 28,
      confirmGroupMaterial('archive-work', 'pair', started.id, started.nonce));
    assert.equal(confirmed.state, 'confirmed');
    const anchor = f.db.audit('audit', false);
    const bundle = f.db.export('audit', anchor.seq);
    const restoredResult = restored.restore('audit', bundle, { seq: anchor.seq, hash: anchor.hash });
    assert.equal(restoredResult.status, 'restored');
    assert.deepEqual(restored.audit('audit', false), anchor);
    const group = query(restored.state(), 'operator',
      { view: 'group', args: { plan: 'archive-work', group: 'pair' } }, at(28));
    assert.equal(group.state, 'confirmed');
    assert.deepEqual(group.members.map((row) => row.floor), [3, 4]);
    const proof = query(restored.state(), 'operator',
      { view: 'group-proof', args: { plan: 'archive-work', group: 'pair' } }, at(28));
    assert.equal(proof.verified, true);
    assert.equal(proof.members.flatMap((row) => row.observed).length, 6);
    assert.equal(inspectState(restored.state(), 'audit').status, 'consistent');
  });
});
