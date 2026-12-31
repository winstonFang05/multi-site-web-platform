const byId = (id) => document.getElementById(id);
const invite = new URLSearchParams(location.hash.slice(1)).get('invite');
if (invite) history.replaceState(null, '', '/');
let action = 'register';
async function api(path, body) {
  const response = await fetch('/api/' + path, {
    cache: 'no-store',
    signal: AbortSignal.timeout(10000),
    ...(body
      ? {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }
      : {}),
  });
  if (!response.ok) throw new Error('Check your access and try again.');
  return response.json();
}
async function refresh() {
  const { role, registered, guests } = await api('session');
  const owner = role === 'owner';
  const guest = role === 'visitor';
  byId('logout').hidden = !role;
  byId('actions').hidden = !!role;
  byId('admin').hidden = !owner;
  byId('retry').hidden = true;
  document.querySelector('nav').hidden = false;
  for (const card of document.querySelectorAll('nav a')) {
    card.dataset.target ??= card.href;
    if (role) card.href = card.dataset.target;
    else card.removeAttribute('href');
  }
  byId('heading').textContent = owner
    ? 'Your library'
    : guest
      ? 'Guest library'
      : invite
        ? 'Join the course'
        : 'Choose how to start';
  byId('summary').textContent = owner
    ? 'Both activities are open. Your progress syncs as you learn.'
    : guest
      ? 'You have course access. Progress stays in this browser.'
      : invite
        ? 'Register a passkey to accept your invitation.'
        : 'Use a passkey for both activities, or try the course as a guest.';
  const piano = document.querySelector('[data-nav-id=piano]');
  piano.hidden = guest;
  action = registered && !invite ? 'login' : 'register';
  byId('passkey').textContent =
    action === 'register' ? 'Create Passkey' : 'Sign In With Passkey';
  byId('preview').hidden = !!invite;
  const list = byId('guests');
  list.replaceChildren();
  if (!owner) return;
  if (!guests.length) list.textContent = 'No guests yet.';
  for (const [index, guest] of guests.entries()) {
    const row = document.createElement('div');
    row.className = 'guest';
    row.textContent = guest.label + ' ' + (guests.length - index);
    const button = document.createElement('button');
    button.textContent = 'Revoke Access';
    button.className = 'link';
    row.append(button);
    list.append(row);
    button.onclick = () =>
      perform(button, async () => {
        await api('revoke', { id: guest.id });
        byId('share').hidden = true;
        byId('message').textContent = 'Access revoked.';
        await refresh();
      });
  }
}

let pending = false;
async function perform(button, task) {
  if (pending) return;
  pending = true;
  byId('message').textContent = '';
  button.ariaBusy = 'true';
  try {
    await task();
  } catch {
    byId('message').textContent =
      button.id === 'passkey'
        ? 'Passkey setup or sign-in stopped. Try again in a supported browser.'
        : 'Could not finish. Check the local server and try again.';
    byId('retry').hidden = false;
  } finally {
    button.ariaBusy = 'false';
    pending = false;
  }
}
byId('passkey').onclick = () =>
  perform(byId('passkey'), async () => {
    const { id, options } = await api(action + '/start', { invite });
    const credential =
      action === 'register'
        ? await navigator.credentials.create({
            publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options),
          })
        : await navigator.credentials.get({
            publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options),
          });
    await api(action + '/finish', { invite, id, credential: credential.toJSON() });
    location.replace('/');
  });
byId('preview').onclick = () =>
  perform(byId('preview'), async () => {
    await api('visit', {});
    await refresh();
  });
byId('logout').onclick = () =>
  perform(byId('logout'), async () => {
    await api('logout', {});
    location.replace('/');
  });
byId('invite').onclick = () =>
  perform(byId('invite'), async () => {
    const { invite } = await api('invite', {});
    byId('url').value = location.origin + '/#invite=' + invite;
    byId('share').hidden = false;
    byId('url').select();
    await refresh();
  });
byId('retry').onclick = () => perform(byId('retry'), refresh);
window.addEventListener('pageshow', (event) => {
  if (event.persisted) location.reload();
});
perform(byId('retry'), refresh);
