export const ROOT = '/_browser-cache/';
export const META = 'demo-web-platform-cache-state-v1';
export const CACHE = 'demo-web-platform-resource-cache-v1';
export const songPath = (path) => path.startsWith('/recordings/');
const fingerprint = /\.[a-f0-9]{16}\.[a-z0-9]+$/i;

export function versionedPath(path) {
  return (
    path.startsWith('/') &&
    !/^\/(?:api|auth|passkey|private|_demo|_browser-cache)(?:\/|$)/.test(path) &&
    !/[?#\\]/.test(path) &&
    fingerprint.test(path)
  );
}

export const blockBytes = 4 * 1024 * 1024;
export function videoAsset(path, type) {
  return (
    /^video\//i.test(type) ||
    /\.(?:mp4|webm|mov|m4v|mkv|avi|mpg|mpeg|ogv|m3u8|m4s|ts)(?:[?#]|$)/i.test(path)
  );
}
