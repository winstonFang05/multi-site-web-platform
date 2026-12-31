export const port = Number(process.env.DEMO_PORT || 4177);
if (!Number.isInteger(port) || port < 1024 || port > 65535)
  throw Error('Choose an unprivileged port');
export const hosts = {
  homepage: 'localhost:' + port,
  course: 'course.localhost:' + port,
  piano: 'piano.localhost:' + port,
};
export const platform = { homeUrl: 'http://' + hosts.homepage + '/' };
export function siteUrl(name) {
  if (!Object.hasOwn(hosts, name)) throw Error('Unregistered host: ' + name);
  return 'http://' + hosts[name] + '/';
}
