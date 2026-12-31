import { buildSite } from '../packages/web-platform/build.mjs';
import { listSites } from '../packages/web-platform/config.mjs';
for (const site of await listSites()) {
  const { stats } = await buildSite(site);
  console.log(site, stats.rebuilt, 'built,', stats.reused, 'reused,', stats.bytes, 'bytes');
}
