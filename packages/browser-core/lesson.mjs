import { createCloudStore } from './sync.mjs';
import { operate, ALL_ASSETS } from '../web-platform/browser-cache/runtime/storage.mjs';
import { createPreloadProgress } from './preload.mjs';

const el = (id) => document.getElementById(id);
export const mergeProgress = (first, second) => ({
  completed: Math.max(first.completed, second.completed),
});
const initialValue = { completed: 0 };
function parse(raw) {
  try {
    const { completed } = JSON.parse(raw);
    if (Number.isInteger(completed) && completed >= 0 && completed <= 3)
      return { completed };
  } catch {}
  return initialValue;
}

async function session() {
  const response = await fetch('/api/session', {
    cache: 'no-store',
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw Error();
  return response.json();
}
function block() {
  el('lesson').hidden = true;
  el('controls').hidden = true;
  el('status').textContent = 'Access ended. Return to the library to sign in.';
}

export async function startLesson(site, steps, render) {
  let identity;
  try {
    identity = await session();
  } catch {
    el('status').textContent = 'Could not open your progress. Reload to try again.';
    el('reload').hidden = false;
    el('reload').onclick = () => location.reload();
    return;
  }
  if (!identity.role) return block();
  const key = site + ':' + (site === 'course' ? 'progress' : 'practice') + ':v1';
  const storageKey = key + ':' + identity.scope;
  const local = identity.role === 'visitor';
  let count = -1;
  let store;
  function show({ completed }) {
    if (completed === count) return;
    count = completed;
    el('counter').textContent = completed + ' of 3 complete';
    [...el('steps').children].forEach((bar, i) =>
      bar.classList.toggle('filled', i < completed),
    );
    el('feedback').textContent = '';
    el('exercise').replaceChildren();
    if (completed === 3) {
      el('title').textContent = 'All three complete';
      el('prompt').textContent =
        site === 'course'
          ? 'You handled a stale write, a lost reply and a concurrent edit.'
          : 'You found three notes using the groups of black keys.';
      el('back').hidden = false;
    } else {
      const step = steps[completed];
      el('title').textContent = step.title;
      el('prompt').textContent = step.prompt;
      render(el('exercise'), step, (answer) => {
        if (count !== completed) return;
        if (answer !== step.answer) {
          el('feedback').textContent = step.hint;
          return;
        }
        const next = { completed: completed + 1 };
        if (local) {
          try {
            localStorage.setItem(storageKey, JSON.stringify(next));
          } catch {
            el('status').textContent =
              'Browser storage unavailable. Progress lasts until you leave.';
          }
          show(next);
        } else store.set(next);
        el('title').focus({ preventScroll: true });
      });
    }
  }
  el('lesson').hidden = false;
  el('controls').hidden = false;
  if (local) {
    el('status').textContent = 'Guest progress stays in this browser.';
    try {
      show(parse(localStorage.getItem(storageKey)));
    } catch {
      show(initialValue);
    }
  } else {
    let delay;
    store = createCloudStore({
      key,
      storageKey,
      initialValue,
      parse,
      merge: mergeProgress,
      isEmpty: (value) => !value.completed,
      onChange: show,
      onStatus({ state, retryable }) {
        clearTimeout(delay);
        el('retry').hidden = !retryable;
        if (state === 'login' || state === 'local') return block();
        const paint = () => {
          el('status').textContent = {
            synced: 'Progress synced.',
            syncing: 'Syncing progress…',
            offline: 'Sync paused. Keep this page open to retry.',
          }[state];
        };
        if (state === 'syncing') {
          el('status').textContent = '';
          delay = setTimeout(paint, 300);
        } else paint();
      },
    });
    show(store.get());
    store.start();
    el('retry').onclick = store.retry;
  }
  const verify = async () => {
    try {
      if ((await session()).scope !== identity.scope) block();
    } catch {
      /* The store keeps pending edits until reconnect. */
    }
  };
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) verify();
  });
  window.addEventListener('online', verify);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) verify();
  });
  const button = el('cache');
  button.onclick = async () => {
    button.disabled = true;
    button.ariaBusy = 'true';
    const id = crypto.randomUUID();
    const meter = createPreloadProgress((value) => {
      el('download').textContent = 'Checking files… ' + Math.round(value) + '%';
    });
    el('download').textContent = '';
    let visible = false;
    const timer = setTimeout(() => {
      visible = true;
    }, 300);
    try {
      if (!('serviceWorker' in navigator)) throw Error();
      await navigator.serviceWorker.register('/worker.js', { updateViaCache: 'none' });
      const { report } = await operate(
        'preload',
        ALL_ASSETS,
        (percent) => {
          if (visible) meter.update({ id, percent });
        },
        undefined,
        id,
      );
      if (report.failed || report.blocked) throw Error();
      el('download').textContent = report.downloaded
        ? report.ready + ' files verified. ' + report.reused + ' reused.'
        : 'All ' + report.ready + ' files reused. No new downloads.';
      button.textContent = 'Check Again';
    } catch {
      await verify();
      el('download').textContent =
        'Could not verify the files. Check your connection and try again.';
      button.textContent = 'Retry Download';
    } finally {
      clearTimeout(timer);
      meter.cancel();
      button.disabled = false;
      button.ariaBusy = 'false';
    }
  };
}
