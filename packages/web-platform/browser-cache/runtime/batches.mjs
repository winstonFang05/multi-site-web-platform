import { maxMembers, maxPackBytes, maxMemberBytes } from './pack-limits.mjs';
import { AccessError, readPack } from './integrity.mjs';

// Partial repairs always use single files. Each asset owns exactly one slot
// in the plan, even if a malformed index references it twice.
export function batches(data, pending) {
  if (!Array.isArray(data.packs)) return pending;
  const remaining = new Set(pending);
  const result = [];
  for (const pack of data.packs) {
    if (
      !/^[a-f0-9]{64}$/.test(pack?.hash) ||
      !Number.isSafeInteger(pack.bytes) ||
      pack.bytes <= 0 ||
      pack.bytes > maxPackBytes ||
      !Array.isArray(pack.indices) ||
      pack.indices.length < 3 ||
      pack.indices.length > maxMembers ||
      !pack.indices.every(Number.isSafeInteger)
    )
      continue;
    const members = pack.indices.map((index) => data.assets[index]);
    if (
      new Set(members).size !== members.length ||
      !members.every(
        (item) =>
          remaining.has(item) && !item.blocks && item.bytes <= maxMemberBytes(item.type),
      )
    )
      continue;
    for (const item of members) remaining.delete(item);
    result.push({ pack, members });
  }
  return result.concat([...remaining]);
}

export async function storeBatch(batch, store, blocked, audit, retryMembers) {
  if (!batch.members) return store(batch);
  let files;
  try {
    files = await readPack(batch.pack, batch.members, audit);
  } catch (error) {
    if (error instanceof AccessError) return blocked(error);
    // Return only the verified plan's missing members to the same scheduler.
    if (retryMembers) return retryMembers(batch.members);
  }
  for (const [i, item] of batch.members.entries()) {
    if ((await store(item, files?.[i])) === false) return false;
  }
}

// Keep the first pack and a lane for short requests. Start the longest
// streams early and leave smaller media to fill gaps under the byte cap.
const budget = 24 * 1024 * 1024;
const largeBytes = 2 * 1024 * 1024;
export function planTransfers(items) {
  const short = [],
    media = [];
  for (const item of items) {
    if (!item.members && item.bytes > largeBytes) media.push(item);
    else short.push(item);
  }
  if (!media.length) return items;
  media.sort((a, b) => b.bytes - a.bytes);
  const first = media.shift();
  // Reserve a third of the budget for the first wave of short requests.
  const next = media.findIndex(
    (item) => item.bytes <= budget / 3 && item.bytes + first.bytes <= (2 * budget) / 3,
  );
  const pair = next < 0 ? [first] : [first, ...media.splice(next, 1)];
  return [
    ...short.slice(0, 1),
    ...pair,
    ...short.slice(1, 10),
    ...media,
    ...short.slice(10),
  ];
}

export async function drain(items, limit, visit) {
  const active = new Set();
  let used = 0,
    large = 0,
    huge = 0,
    stopped = false;
  const remaining = items.slice();
  const retryMembers = (members) => {
    remaining.push(...members);
  };
  while ((remaining.length || active.size) && !stopped) {
    const index =
      active.size < limit
        ? remaining.findIndex((item) => {
            const bytes = item.pack?.bytes ?? item.bytes;
            return (
              (!used || used + bytes <= budget) &&
              (bytes <= largeBytes || large < Math.min(limit, 5)) &&
              (bytes <= budget / 3 || !huge)
            );
          })
        : -1;
    if (index < 0) {
      await Promise.race(active);
      continue;
    }
    const [item] = remaining.splice(index, 1);
    const bytes = item.pack?.bytes ?? item.bytes;
    const big = Number(bytes > largeBytes);
    const oversized = Number(bytes > budget / 3);
    used += bytes;
    large += big;
    huge += oversized;
    const task = visit(item, retryMembers).then((result) => {
      if (result === false) stopped = true;
      used -= bytes;
      large -= big;
      huge -= oversized;
      active.delete(task);
    });
    active.add(task);
  }
  await Promise.all(active);
}
