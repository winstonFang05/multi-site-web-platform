import { siteUrl } from '../../packages/contracts/platform.mjs';
export default {
  directoryIndex: true,
  adapter: 'local',
  access: 'public',
  url: siteUrl('homepage'),
  runtimeRoutes: ['/api/', '/_browser-cache/', '/go/', '/worker.js'],
};
