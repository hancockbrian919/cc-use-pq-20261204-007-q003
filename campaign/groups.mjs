import { assertGroupCombination, recoveryPairCompatible } from '../catalog/compatibility.mjs';
import { releaseAvailable, releaseOf } from '../catalog/releases.mjs';
import { observationStatus } from '../observations/receipt.mjs';
import { digest, ensure, fields, named, own, phrase, stamp } from '../protocol/value.mjs';
import { unwind } from '../maintenance/recovery.mjs';
import {
  availableSlot, discardCandidate, stableSlot, stationKeyUsable, stationOf, stationRole,
} from '../stations/slots.mjs';
import { familyOf, permit } from '../trust/scope.mjs';
import { findGroupDeclaration, groupMemberOf } from './group-model.mjs';
import { planLive, planOf, recordProgress } from './plan.mjs';

function incidentRecord(ctx, code, note, extra = {}) {
  return { at: ctx.now, actor: ctx.actor, request: ctx.request, cause: code, note, ...extra };
}

// 读取一组在当前状态下收尾时会使用的恢复槽位：试启中取原稳定槽，
// 仅预装未启动时取当前 boot（候选槽在另一位置）。
export function assessGroupRecovery(state, declaration) {
  const pair = declaration.members.map((member) => {
    const station = stationOf(state, member.station);
    const position = station.trial ? station.trial.previous : station.boot;
    const slot = position ? station.slots[position] : null;
    const trusted = Boolean(slot && availableSlot(state, slot));
    return {
      station: member.station, position,
      release: slot?.release ?? null, version: slot?.version ?? 0,
      manifest: slot?.manifest ?? null, trusted,
    };
  });
  const slots = declaration.members.map((member) => {
    const station = stationOf(state, member.station);
    const position = station.trial ? station.trial.previous : station.boot;
    return position ? station.slots[position] : null;
  });
  const compatible = pair.every((row) => row.trusted) &&
    recoveryPairCompatible(slots[0], slots[1], state.releases);
  return { compatible, pair };
}

function validateStart(state, actor, plan, declaration, rawStages, ctx) {
  permit(state, actor, 'operator', plan.pool);
  ensure(rawStages && Object.getPrototypeOf(rawStages) === Object.prototype,
    'group_stages', '需要按台架给出各自的预装请求号');
  const given = Object.keys(rawStages).sort();
  const expected = declaration.members.map((member) => member.station).sort();
  ensure(given.length === expected.length && given.every((key, index) => key === expected[index]),
    'group_stages', '预装凭据必须恰好对应组内两台台架');
  const prepared = [];
  for (const member of declaration.members) {
    const station = stationOf(state, member.station);
    stationRole(state, actor, station, 'operator');
    ensure(station.pool === plan.pool, 'plan_scope', '成组台架不属于此班组');
    const stageRequest = named(rawStages[member.station], '预装请求号');
    const reservation = station.reservation;
    ensure(reservation && reservation.plan === plan.id && reservation.stage === stageRequest &&
      reservation.group === declaration.id, 'group_stage', '未找到该组成员经核验的原预装材料');
    ensure(!station.trial, 'group_state', '台架已经在试启中');
    ensure(planLive(state, plan, ctx.now), 'activation_window', '当前不允许开始成组试验');
    ensure(stationKeyUsable(state, station, ctx.now), 'station_key', '台架签名资格当前不可用');
    stableSlot(state, station);
    const release = releaseOf(state, member.release);
    ensure(releaseAvailable(state, release), 'plan_release', '组内材料当前不可用');
    const slot = station.slots[reservation.slot];
    ensure(slot && slot.release === member.release && slot.manifest === release.digest &&
      slot.version === release.version && slot.version > station.floor,
      'group_material', '预装材料与工作单核准的组内适用材料不一致');
    prepared.push({ member, station, reservation, release, slot });
  }
  // 开始试验的硬门槛：双方必须持有经独立检验、互相覆盖的核准组合。
  assertGroupCombination(state, declaration);
  return prepared;
}

export function startGroup(state, actor, raw, ctx) {
  fields(raw, ['kind', 'plan', 'group', 'stages', 'note']);
  const plan = planOf(state, raw.plan);
  const declaration = findGroupDeclaration(plan, named(raw.group, '成组代号'));
  ensure(declaration, 'group_unknown', '工作单没有此成组代号');
  const run = plan.groupRuns[declaration.id];
  ensure(run && run.state === 'declared', 'group_state', '成组试验已经开始或已经收尾');
  const prepared = validateStart(state, actor, plan, declaration, raw.stages, ctx);
  const now = ctx.now;
  const groupNonce = stamp({ group: declaration.id, plan: plan.id, start: ctx.request, activated: now });
  const combination = declaration.members.map((member) => {
    const release = releaseOf(state, member.release);
    return { station: member.station, release: release.id, version: release.version, manifest: release.digest };
  });
  const memberRuns = {};
  const members = [];
  for (const item of prepared) {
    const { member, station, reservation, release } = item;
    const previous = station.boot;
    const family = familyOf(state, station.family);
    const deadline = Math.min(plan.ends, now + family.sampleTimeout * 1000);
    const nonce = stamp({ group: ctx.request, groupId: declaration.id, station: station.id,
      slot: reservation.slot, activated: now });
    station.trial = {
      id: ctx.request, plan: plan.id, station: station.id, group: declaration.id, groupTrial: ctx.request,
      release: member.release, actor, slot: reservation.slot, previous, nonce,
      activated: now, deadline, samples: {},
    };
    station.boot = reservation.slot;
    memberRuns[station.id] = { trial: ctx.request, nonce, slot: reservation.slot, previous,
      activated: now, deadline, release: member.release };
    recordProgress(plan, station, { status: 'trial', trial: ctx.request, group: declaration.id,
      groupTrial: ctx.request, previous, activated: now, deadline, nonce,
      observationKey: station.key });
    members.push({ station: station.id, trial: ctx.request, nonce, slot: reservation.slot,
      previous, deadline, release: member.release, version: release.version });
  }
  run.state = 'running';
  run.trial = { id: ctx.request, nonce: groupNonce, started: now, actor, combination, members: memberRuns };
  return { id: ctx.request, plan: plan.id, group: declaration.id, state: 'running',
    nonce: groupNonce, note: phrase(raw.note), combination, members };
}

function collectGroupSamples(declaration, state) {
  const samples = [];
  for (const member of declaration.members) {
    const station = stationOf(state, member.station);
    for (const sample of Object.values(station.trial?.samples ?? {})) samples.push(sample);
  }
  return samples;
}

export function confirmGroup(state, actor, raw, ctx) {
  fields(raw, ['kind', 'plan', 'group', 'trial', 'nonce', 'note']);
  const plan = planOf(state, raw.plan);
  permit(state, actor, 'controller', plan.pool);
  const declaration = findGroupDeclaration(plan, named(raw.group, '成组代号'));
  ensure(declaration, 'group_unknown', '工作单没有此成组代号');
  const run = plan.groupRuns[declaration.id];
  ensure(run && run.state === 'running' && run.trial, 'group_state', '成组试验尚未开始或已经收尾');
  ensure(raw.trial === run.trial.id && digest(raw.nonce) === raw.nonce,
    'confirmation_binding', '复核需指向当次成组启动并携带其摘要');
  ensure(raw.nonce === run.trial.nonce, 'confirmation_binding', '成组启动摘要不匹配');
  const note = phrase(raw.note);
  const stagedBy = declaration.members.map((member) => own(plan.progress, member.station)?.stagedBy);
  const samples = collectGroupSamples(declaration, state);
  ensure(actor !== run.trial.actor && actor !== plan.owner && !stagedBy.includes(actor) &&
    !samples.some((sample) => sample.actor === actor),
  'confirmation_independent', '成组共同确认人须独立于启动、预装、现场回证与工作单申请');
  const checks = [];
  for (const member of declaration.members) {
    const station = stationOf(state, member.station);
    const work = own(plan.progress, member.station);
    const trial = station.trial;
    const binding = run.trial.members[station.id];
    ensure(trial && work?.group === declaration.id && work?.groupTrial === run.trial.id &&
      trial.group === declaration.id && trial.groupTrial === run.trial.id && trial.id === run.trial.id &&
      trial.activated === binding.activated && trial.nonce === binding.nonce &&
      trial.release === member.release,
    'group_trial_binding', '双方实际运行的配置不属于同一次成组试验');
    ensure(ctx.now < trial.deadline && planLive(state, plan, ctx.now) &&
      stationKeyUsable(state, station, ctx.now), 'confirmation_evidence', '现场证据不足、窗口已过或签名资格不可用');
    ensure(observationStatus(trial).complete, 'confirmation_evidence', '组内尚有通道回证未齐或未通过');
    const slot = station.slots[trial.slot];
    const release = releaseOf(state, member.release);
    const combo = run.trial.combination.find((row) => row.station === station.id);
    ensure(station.boot === trial.slot && slot && slot.release === trial.release &&
      slot.version > station.floor && slot.manifest === release.digest &&
      combo?.release === member.release && combo?.version === slot.version && combo?.manifest === slot.manifest,
    'confirmation_slot', '启动位置、现场证据与核准组合不一致');
    checks.push({ member, station, trial, slot, release });
  }
  assertGroupCombination(state, declaration);
  const members = [];
  const proofs = [];
  for (const { member, station, trial, slot } of checks) {
    slot.confirmedAt = ctx.now;
    // 版本下限只在整组共同确认时、对每台分别提高到各自适用材料版本。
    station.floor = slot.version;
    station.reservation = null;
    station.trial = null;
    const proof = stamp(trial.samples);
    slot.confirmation = { plan: plan.id, trial: run.trial.id, group: declaration.id, proof };
    recordProgress(plan, station, { status: 'confirmed', confirmed: ctx.now, confirmedBy: actor,
      note, proof, samples: trial.samples, group: declaration.id, groupTrial: run.trial.id });
    proofs.push({ station: station.id, release: member.release, version: slot.version, proof });
    members.push({ station: station.id, boot: station.boot, floor: station.floor, proof });
  }
  const groupProof = stamp({ group: declaration.id, trial: run.trial.id, confirmedAt: ctx.now, members: proofs });
  run.state = 'confirmed';
  run.trial.confirmation = { actor, at: ctx.now, note, proof: groupProof, request: ctx.request };
  return { id: ctx.request, plan: plan.id, group: declaration.id, state: 'confirmed',
    proof: groupProof, members };
}

// 组收敛：先摘除两台的未确认候选，再为整组寻找相容的可信恢复组合。
// 找不到时两台一起标为 blocked（需要现场人员处理），绝不分别挑旧槽宣布恢复。
export function convergeGroup(state, plan, declaration, ctx, cause) {
  const run = plan.groupRuns[declaration.id];
  if (!run || run.state === 'confirmed') return [];
  if (run.state === 'converged' || run.state === 'blocked') return [];
  const resolution = { at: ctx.now, actor: ctx.actor, request: ctx.request,
    cause: { code: cause.code, note: cause.note } };
  const prepared = declaration.members.map((member) => {
    const station = stationOf(state, member.station);
    const trial = station.trial;
    const reservation = station.reservation;
    const fallbackPosition = trial ? trial.previous : station.boot;
    const priorRelease = reservation ? station.slots[reservation.slot]?.release ?? null : null;
    discardCandidate(station);
    station.trial = null;
    const fallbackSlot = fallbackPosition ? station.slots[fallbackPosition] : null;
    const trusted = Boolean(fallbackSlot && availableSlot(state, fallbackSlot));
    return { member, station, trial, fallbackPosition, fallbackSlot, trusted, priorRelease };
  });
  const recovery = {
    compatible: prepared.every((row) => row.trusted) &&
      recoveryPairCompatible(prepared[0].fallbackSlot, prepared[1].fallbackSlot, state.releases),
    pair: prepared.map((row) => ({ station: row.member.station, position: row.fallbackPosition,
      release: row.fallbackSlot?.release ?? null, version: row.fallbackSlot?.version ?? 0,
      manifest: row.fallbackSlot?.manifest ?? null, trusted: row.trusted })),
  };
  const results = [];
  if (recovery.compatible) {
    for (const row of prepared) {
      row.station.boot = row.fallbackPosition;
      row.station.blocked = null;
      row.station.lastMaintenance = incidentRecord(ctx, cause.code, cause.note,
        { kind: 'group-fallback', group: declaration.id, prior: row.priorRelease, slot: row.fallbackPosition,
          recovery });
      const status = row.trial ? 'rolled-back' : 'cancelled';
      recordProgress(plan, row.station, { ...own(plan.progress, row.member.station), status,
        stop: { ...resolution, code: cause.code, note: cause.note },
        samples: row.trial?.samples ?? {}, proof: row.trial ? stamp(row.trial.samples) : null,
        group: declaration.id });
      results.push({ station: row.member.station, status, boot: row.fallbackPosition,
        floor: row.station.floor, group: declaration.id, groupState: 'converged' });
    }
    run.state = 'converged';
    run.outcome = { ...resolution, status: 'converged', recovery };
  } else {
    for (const row of prepared) {
      const incident = incidentRecord(ctx, cause.code, cause.note,
        { kind: 'group-blocked', group: declaration.id, recovery });
      row.station.boot = null;
      row.station.blocked = incident;
      row.station.lastMaintenance = incidentRecord(ctx, cause.code, cause.note,
        { kind: 'group-blocked', group: declaration.id, prior: row.priorRelease, slot: null, recovery });
      recordProgress(plan, row.station, { ...own(plan.progress, row.member.station), status: 'blocked',
        stop: { ...resolution, code: cause.code, note: cause.note },
        samples: row.trial?.samples ?? {}, proof: row.trial ? stamp(row.trial.samples) : null,
        group: declaration.id });
      results.push({ station: row.member.station, status: 'blocked', boot: null,
        floor: row.station.floor, group: declaration.id, groupState: 'blocked' });
    }
    run.state = 'blocked';
    run.outcome = { ...resolution, status: 'blocked', needsField: true, recovery };
  }
  return results;
}

// 维护路径的统一出口：台架属于尚未收尾的组时整组收敛，否则走原单台流程。
export function convergeStationWork(state, station, ctx, cause) {
  if (!station.reservation) return [];
  const plan = planOf(state, station.reservation.plan);
  const declaration = findGroupDeclaration(plan, plan.groups?.find((group) =>
    groupMemberOf(group, station.id))?.id ?? null);
  const run = declaration ? plan.groupRuns[declaration.id] : null;
  if (!declaration || !run || run.state === 'confirmed') {
    const result = unwind(state, station, ctx, cause);
    return result ? [result] : [];
  }
  if (run.state === 'converged' || run.state === 'blocked') return [];
  return convergeGroup(state, plan, declaration, ctx, cause);
}
