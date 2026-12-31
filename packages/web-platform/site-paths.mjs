import shared from '../../infra/registry/mounts.json' with { type: 'json' };
import folders from '../../infra/registry/folders.json' with { type: 'json' };

// Application folders are independent of navigation. Deployment names remain stable across moves.
export const siteNames = Object.keys(folders).sort();
if (new Set(Object.values(folders)).size !== siteNames.length)
  throw Error('Duplicate site folder');
for (const [name, folder] of Object.entries(folders)) {
  if (!/^[a-z][a-z0-9-]*$/.test(name) || !/^[a-z][a-z0-9-]*$/.test(folder)) {
    throw Error('Invalid site registry entry: ' + name);
  }
}

export function sitePath(name) {
  if (!Object.hasOwn(folders, name)) throw Error('Unknown site: ' + name);
  return 'apps/' + folders[name];
}

// These pages share a deployment with another section, but have their own source.
const mounts = new Map(Object.entries(shared));
for (const [name, entries] of mounts) {
  sitePath(name);
  for (const { file, directory, target, navigation } of entries) {
    if (
      Boolean(file) === Boolean(directory) ||
      !/^apps\/[a-z][a-z0-9-]*\/src(?:\/[\w.-]+)*$/.test(file ?? directory) ||
      (file ?? directory).split('/').includes('..') ||
      !/^\/[a-z][\w.-]*$/.test(target) ||
      (navigation &&
        (!file || !/^apps\/[a-z][a-z0-9-]*\/navigation\.json$/.test(navigation)))
    ) {
      throw Error('Invalid source mount: ' + name);
    }
  }
}
export const navigationFile = 'apps/homepage/navigation.json';
export const sourceMounts = (name) => mounts.get(name) ?? [];

export function sourceOwner(file) {
  for (const [name, entries] of mounts) {
    for (const entry of entries) {
      if (
        entry.file === file ||
        (entry.directory && file.startsWith(entry.directory + '/'))
      )
        return name;
    }
  }
  return siteNames.find((name) => file.startsWith(sitePath(name) + '/src/'));
}
