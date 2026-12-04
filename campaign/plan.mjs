import { releaseAvailable, releaseOf } from '../catalog/releases.mjs';
import { assertGroupCombination } from '../catalog/compatibility.mjs';
import { digest, ensure, fields, indexed, int, names, own, phrase, stamp, time } from '../protocol/value.mjs';
import { stationOf } from '../stations/slots.mjs';
import { permit, poolOf } from '../trust/scope.mjs';
import { groupTally, parseGroupDeclarations } from './group-model.mjs';

const maxWindow = 24 * 3600000;

export function planOf(state, id) {
  return indexed(state.plans, id, 'plan', '工作单');
}

function proposal(state, raw, now) {
  const pool = poolOf(state, raw.pool);
  const release = releaseOf(state, raw.release);
  ensure(pool.family === release.family && releaseAvailable(state, release), 'plan_release', '工作单版本不适用于此班组');
  const cohort = names(raw.stations, 2, 30);
  const pilots = names(raw.pilots, 1, cohort.length - 1);
  ensure(pilots.every((key) => cohort.includes(key)) &&
    cohort.every((key) => stationOf(state, key).pool === pool.id),
  'plan_cohort', '工作单和试点台架须属于同一班组');
  const starts = time(raw.starts);
  const ends = time(raw.ends);
  ensure(starts >= now && ends > starts && ends - starts <= maxWindow && starts <= now + 7 * maxWindow,
    'plan_window', '工作单窗口无效');
  const minimum = int(raw.minimum, 1, pilots.length);
  const concurrent = int(raw.concurrent, 1, Math.min(pool.trialLimit, cohort.length));
  const groups = parseGroupDeclarations(raw.groups);
  const groupedStations = [];
  for (const group of groups) {
    ensure(concurrent >= group.members.length, 'group_concurrency', '成组试验需要为组内每台保留并发位置');
    for (const member of group.members) {
      const station = stationOf(state, member.station);
      ensure(station.pool === pool.id && cohort.includes(member.station),
        'plan_cohort', '成组台架须属于本工作单同一班组');
      ensure(pilots.includes(member.station), 'group_pilot', '成组启用和确认的台架必须列入试点');
      const memberRelease = releaseOf(state, member.release);
      ensure(memberRelease.family === pool.family && releaseAvailable(state, memberRelease),
        'plan_release', '组内各自适用材料不适用于此班组或已不可用');
      groupedStations.push(member.station);
    }
  }
  ensure(new Set(groupedStations).size === groupedStations.length,
    'group_member', '同一台架不能在同一工作单加入多个组');
  return { pool: pool.id, release: release.id, manifest: release.digest, cohort, pilots, minimum, concurrent,
    starts, ends, groups };
}

export function submitPlan(state, actor, raw, ctx) {
  fields(raw, ['kind', 'pool', 'release', 'stations', 'pilots', 'minimum', 'concurrent', 'starts', 'ends', 'note'],
    ['groups']);
  permit(state, actor, 'maintainer', raw.pool);
  const target = proposal(state, raw, ctx.now);
  const fingerprint = stamp(target);
  const groupRuns = Object.fromEntries(target.groups.map((group) => [group.id,
    { state: 'declared', trial: null, outcome: null }]));
  const plan = { id: ctx.request, ...target, fingerprint, owner: actor, created: ctx.now,
    note: phrase(raw.note), approval: null, expansion: null, freeze: null, progress: {}, groupRuns };
  state.plans[plan.id] = plan;
  return { id: plan.id, fingerprint, pilots: plan.pilots, starts: plan.starts, ends: plan.ends,
    groups: groupTally(plan).groups };
}

export function approvePlan(state, actor, raw, ctx) {
  fields(raw, ['kind', 'plan', 'fingerprint', 'note']);
  const plan = planOf(state, raw.plan);
  permit(state, actor, 'controller', plan.pool);
  ensure(actor !== plan.owner && !plan.approval && !plan.freeze, 'plan_independent', '须独立批准且工作单可办理');
  ensure(ctx.now < plan.ends && releaseAvailable(state, releaseOf(state, plan.release)),
    'plan_release', '原计划窗口或版本已不可用');
  ensure(digest(raw.fingerprint) === plan.fingerprint, 'plan_fingerprint', '批准范围与工作单不符');
  for (const group of plan.groups ?? []) {
    for (const member of group.members) {
      ensure(releaseAvailable(state, releaseOf(state, member.release)), 'plan_release',
        '组内材料当前不可用，不能核准该组合');
    }
    // 批准的是指纹锁定的完整组范围；双方材料必须落在各自独立检验的相容范围内。
    assertGroupCombination(state, group);
  }
  plan.approval = { actor, at: ctx.now, note: phrase(raw.note) };
  return { id: plan.id, state: 'approved', fingerprint: plan.fingerprint, groups: groupTally(plan).groups };
}

export function planLive(state, plan, now) {
  return Boolean(plan.approval && !plan.freeze && plan.starts <= now && now < plan.ends &&
    releaseAvailable(state, releaseOf(state, plan.release)));
}

export function pilotTally(plan) {
  const results = { passed: 0, failed: 0, unfinished: 0 };
  for (const id of plan.pilots) {
    const progress = own(plan.progress, id);
    if (progress?.status === 'confirmed') results.passed += 1;
    else if (['rolled-back', 'blocked', 'cancelled'].includes(progress?.status)) results.failed += 1;
    else results.unfinished += 1;
  }
  return results;
}

export function expandPlan(state, actor, raw, ctx) {
  fields(raw, ['kind', 'plan', 'note']);
  const plan = planOf(state, raw.plan);
  permit(state, actor, 'controller', plan.pool);
  ensure(actor !== plan.owner && !plan.expansion && planLive(state, plan, ctx.now),
    'expansion_state', '须在窗口内独立办理工作单扩面');
  const totals = pilotTally(plan);
  ensure(totals.passed >= plan.minimum && !totals.failed &&
    !plan.pilots.some((id) => ['staged', 'trial'].includes(own(plan.progress, id)?.status)),
  'expansion_evidence', '试点未达到门槛、存在失败或有未结试点');
  if ((plan.groups ?? []).length) {
    const tally = groupTally(plan);
    ensure(tally.total === tally.confirmed, 'group_unresolved',
      '成组兼容试验尚未以组为单位共同确认，不能扩面');
  }
  plan.expansion = { actor, at: ctx.now, pilots: totals, groups: groupTally(plan), note: phrase(raw.note) };
  return { id: plan.id, state: 'expanded', totals, groups: groupTally(plan) };
}

export function slotEntitlement(state, plan, station, now) {
  ensure(planLive(state, plan, now) && station.pool === plan.pool && station.family === releaseOf(state, plan.release).family &&
    plan.cohort.includes(station.id), 'plan_scope', '此台架当前不在批准范围内');
  ensure(plan.pilots.includes(station.id) || plan.expansion, 'pilot_only', '非试点台架应等待独立扩面');
  ensure(!own(plan.progress, station.id), 'plan_station_used', '此工作单的台架已有办理事实');
  const occupied = Object.values(state.stations).filter((item) => item.pool === plan.pool && item.reservation);
  ensure(occupied.length < poolOf(state, plan.pool).trialLimit &&
    occupied.filter((item) => item.reservation.plan === plan.id).length < plan.concurrent,
  'trial_capacity', '班组或工作单的试点位置已满');
}

export function recordProgress(plan, station, changes) {
  const previous = own(plan.progress, station.id);
  plan.progress[station.id] = { ...previous, ...changes };
  return plan.progress[station.id];
}

export function freezePlan(plan, actor, now, cause, reason) {
  if (plan.freeze) return false;
  plan.freeze = { actor, at: now, cause, reason };
  return true;
}
