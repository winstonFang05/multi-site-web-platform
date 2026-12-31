import { sourceOwner } from '../../packages/web-platform/site-paths.mjs';
// Only published files with an unambiguous owner qualify for local narrowing.
// Keep whole-site checks even for text edits: a longer label can break mobile.
export function affectedSites(files, sites) {
  const owners = new Set();
  for (const file of files) {
    const name = sourceOwner(file);
    if (!sites.includes(name)) return null;
    owners.add(name);
  }
  return owners.size && owners.size < sites.length ? [...owners].sort() : null;
}
