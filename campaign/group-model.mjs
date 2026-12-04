import { ensure, fields, list, named } from '../protocol/value.mjs';

// 成组试验的声明是工作单确定范围指纹的一部分：
// 一组恰好两台成对模拟端，每台指定各自适用的登记材料（版本可以不同）。
export const groupSize = 2;

function member(raw) {
  fields(raw, ['station', 'release']);
  return { station: named(raw.station, '组内台架代号'), release: named(raw.release, '组内材料版本') };
}

export function parseGroup(raw) {
  fields(raw, ['id', 'members']);
  const id = named(raw.id, '成组代号');
  const members = list(raw.members, groupSize, groupSize, member, (row) => row.station)
    .sort((a, b) => a.station.localeCompare(b.station, 'en'));
  ensure(members.length === groupSize, 'group_size', '相容试验组必须恰好包含两台成对台架');
  return { id, members };
}

export function parseGroupDeclarations(raw) {
  if (raw === undefined) return [];
  return list(raw, 1, 20, parseGroup, (row) => row.id)
    .sort((a, b) => a.id.localeCompare(b.id, 'en'));
}

export function findGroupDeclaration(plan, groupId) {
  return plan.groups?.find((group) => group.id === groupId) ?? null;
}

export function groupMemberOf(declaration, stationId) {
  return declaration?.members.find((member) => member.station === stationId) ?? null;
}

export function groupOfStation(plan, stationId) {
  for (const declaration of plan.groups ?? []) {
    if (groupMemberOf(declaration, stationId)) return declaration;
  }
  return null;
}

export function groupRun(plan, groupId) {
  return plan.groupRuns?.[groupId] ?? null;
}

export function groupTally(plan) {
  const groups = (plan.groups ?? []).map((declaration) => ({
    id: declaration.id,
    state: groupRun(plan, declaration.id)?.state ?? 'declared',
    members: declaration.members.map((member) => member.station),
  }));
  return {
    total: groups.length,
    confirmed: groups.filter((row) => row.state === 'confirmed').length,
    running: groups.filter((row) => row.state === 'running').length,
    converged: groups.filter((row) => row.state === 'converged').length,
    blocked: groups.filter((row) => row.state === 'blocked').length,
    declared: groups.filter((row) => row.state === 'declared').length,
    groups,
  };
}
