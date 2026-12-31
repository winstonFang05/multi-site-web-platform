// Shared by the release builder and the browser. Keep binary expansion
// small and allow compressible course data to share a single response.
export const maxMembers = 32;
export const maxPackBytes = 1536 * 1024;
export const maxMemberBytes = (type) =>
  /^(image|font)\//.test(type) ? 128 * 1024 : 512 * 1024;
