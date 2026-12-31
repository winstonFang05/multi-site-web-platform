import { siteUrl } from '../../packages/contracts/platform.mjs';
export default {
  adapter: 'local',
  access: 'passkey',
  url: siteUrl('piano'),
  runtimeRoutes: ['/api/', '/_browser-cache/', '/go/', '/worker.js'],
};
