import { changedFiles, plan } from '../packages/web-platform/deployment/plan.mjs';
const [mode, ...rest] = process.argv.slice(2);
const changed = mode === '--files' ? rest : changedFiles(mode).changed;
console.log(JSON.stringify(await plan(changed), null, 2));
