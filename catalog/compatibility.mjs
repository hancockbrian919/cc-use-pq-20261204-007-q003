import { ensure, fields, int, named } from '../protocol/value.mjs';

// 合成配置的版本号是台架族内单调递增的整数；相容范围用闭区间 [min, max]
// 描述“本清单版本可以与对端哪些版本互通”。范围来自另一把密钥签署的
// 独立检验证，供应方签名清单本身不自带相容结论。
export const maxCompatVersion = 2147483647;

function rangeOf(raw) {
  if (raw && Object.getPrototypeOf(raw) === Object.prototype &&
    (Object.hasOwn(raw, 'min') || Object.hasOwn(raw, 'max'))) {
    fields(raw, ['min', 'max']);
    return { min: int(raw.min, 0, maxCompatVersion), max: int(raw.max, 0, maxCompatVersion) };
  }
  fields(raw, ['min', 'max']);
  return { min: int(raw.min, 0, maxCompatVersion), max: int(raw.max, 0, maxCompatVersion) };
}

// 接受规范形态 { peerFamily, range:{min,max} }，也容忍
// { peerFamily|family, min, max } 与 { family, minVersion, maxVersion }。
export function parseCompatibility(raw, familyId) {
  ensure(raw && Object.getPrototypeOf(raw) === Object.prototype, 'compatibility', '相容范围需要 JSON 对象');
  const familyToken = raw.peerFamily ?? raw.family ?? familyId;
  const peerFamily = named(familyToken, '相容范围台架族');
  ensure(peerFamily === familyId, 'compatibility_family', '相容范围必须绑定清单所在台架族');
  let min;
  let max;
  if (raw.range !== undefined) {
    const range = rangeOf(raw.range);
    min = range.min;
    max = range.max;
  } else if (raw.minVersion !== undefined || raw.maxVersion !== undefined) {
    fields(raw, ['peerFamily', 'family', 'minVersion', 'maxVersion']);
    min = int(raw.minVersion, 0, maxCompatVersion);
    max = int(raw.maxVersion, 0, maxCompatVersion);
  } else {
    fields(raw, ['peerFamily', 'family', 'min', 'max']);
    min = int(raw.min, 0, maxCompatVersion);
    max = int(raw.max, 0, maxCompatVersion);
  }
  ensure(min <= max, 'compatibility_range', '相容范围的下限不得高于上限');
  return { peerFamily, min, max };
}

export function rangeCovers(compat, version) {
  return Boolean(compat) && Number.isSafeInteger(version) &&
    version >= compat.min && version <= compat.max;
}

// 两个已登记版本的相容结论必须双向成立：A 的检验范围覆盖 B 的版本，
// 且 B 的检验范围覆盖 A 的版本。
export function pairRangeCompatible(releaseA, releaseB) {
  const compatA = releaseA?.report?.compatibility ?? null;
  const compatB = releaseB?.report?.compatibility ?? null;
  return rangeCovers(compatA, releaseB?.version) && rangeCovers(compatB, releaseA?.version);
}

// 工作单中声明的一组（两名成员、各自材料）是否构成经独立检验的相容组合。
export function groupCombinationStatus(state, decl) {
  const members = decl.members.map((member) => {
    const release = state.releases[member.release] ?? null;
    return {
      station: member.station, release: member.release,
      version: release ? release.version : null,
      compatibility: release?.report?.compatibility ?? null,
    };
  });
  const [a, b] = members;
  const aCoversPeer = rangeCovers(a.compatibility, b.version);
  const bCoversPeer = rangeCovers(b.compatibility, a.version);
  return {
    compatible: Boolean(a.release && b.release && aCoversPeer && bCoversPeer),
    aCoversPeer, bCoversPeer, members,
  };
}

export function assertGroupCombination(state, decl) {
  const status = groupCombinationStatus(state, decl);
  ensure(status.members.every((row) => row.version !== null), 'group_release', '组内材料版本未登记');
  ensure(status.compatible, 'compatibility_range', '双方配置不在经独立检验的相容范围内');
  return status;
}

// 槽位可以是工厂基线（release=null, version=0）或已确认的登记版本。
// 工厂对工厂永远相容；工厂与登记版本之间要求该版本的检验范围明确覆盖 0。
export function recoveryPairCompatible(slotA, slotB, releases) {
  if (!slotA || !slotB) return false;
  if (slotA.release === null && slotB.release === null) return true;
  if (slotA.release === null) {
    const peer = releases[slotB.release] ?? null;
    return rangeCovers(peer?.report?.compatibility ?? null, 0);
  }
  if (slotB.release === null) {
    const peer = releases[slotA.release] ?? null;
    return rangeCovers(peer?.report?.compatibility ?? null, 0);
  }
  return pairRangeCompatible(releases[slotA.release] ?? null, releases[slotB.release] ?? null);
}
