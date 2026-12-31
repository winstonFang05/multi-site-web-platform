import { start } from './server.mjs';
import { platform } from '../packages/contracts/platform.mjs';
await start();
console.log(
  'Open ' + platform.homeUrl + ' in Chromium. Stop the server to discard demo accounts.',
);
