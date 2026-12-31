// Serialized into an existing entry by the compiler. No extra request, eval or inline CSP exemption.
export function installReadAhead(assets) {
  const slot = Symbol.for('wf.readAhead');
  if (typeof window === 'undefined' || window !== window.top || window[slot]) return;
  const jobs = new Map();
  let loaded = document.readyState === 'complete',
    running = false,
    timer;
  const allowed = () =>
    !document.hidden &&
    !document.prerendering &&
    navigator.onLine !== false &&
    !navigator.connection?.saveData &&
    !/2g$/.test(navigator.connection?.effectiveType);
  function schedule(delay = 40) {
    if (!loaded || running || timer || !allowed()) return;
    timer = setTimeout(() => {
      timer = null;
      if (window.requestIdleCallback) window.requestIdleCallback(run, { timeout: 700 });
      else run();
    }, delay);
  }
  async function run() {
    if (running || !allowed()) return;
    const job = [...jobs.values()].find((item) => !item.promise);
    if (!job) return;
    running = true;
    const ctrl = (job.ctrl = new AbortController());
    const timeout = setTimeout(() => ctrl.abort(), 6000);
    job.promise = Promise.resolve().then(() => job.load(ctrl.signal));
    try {
      await job.promise;
      if (job.ttl && jobs.get(job.key) === job) {
        job.until = Date.now() + job.ttl;
        setTimeout(() => {
          if (jobs.get(job.key) === job) jobs.delete(job.key);
        }, job.ttl);
      }
    } catch {
      if (jobs.get(job.key) === job) jobs.delete(job.key);
    } finally {
      clearTimeout(timeout);
      running = false;
      schedule();
    }
  }
  function queue(key, load, ttl = 0) {
    if (jobs.has(key) || jobs.size >= 12) return;
    jobs.set(key, { key, load, ttl });
    if (loaded) schedule(400);
  }
  function take(key) {
    const job = jobs.get(key);
    jobs.delete(key);
    if (!job || job.until <= Date.now() || job.ctrl?.signal.aborted) return;
    return job.promise;
  }
  function discard(key) {
    jobs.get(key)?.ctrl?.abort();
    jobs.delete(key);
  }
  window[slot] = Object.freeze({ queue, take, discard });
  window.addEventListener(
    'load',
    () => {
      loaded = true;
      schedule(400);
    },
    { once: true },
  );
  window.addEventListener('pagehide', () => {
    clearTimeout(timer);
    timer = null;
    for (const key of jobs.keys()) discard(key);
  });
  const resume = () => {
    if (jobs.size) schedule();
  };
  document.addEventListener('visibilitychange', resume);
  document.addEventListener('prerenderingchange', resume);
  window.addEventListener('online', resume);
  navigator.connection?.addEventListener?.('change', resume);
  for (const [path, kind, selector] of assets) {
    const url = new URL(path, location.href);
    if (url.origin !== location.origin) continue;
    const key = url.href;
    queue(key, async (signal) => {
      if (selector && !document.querySelector(selector)) return;
      if (performance.getEntriesByName(key).length) return;
      if (kind === 'next') {
        const response = await fetch(key, {
          signal,
          credentials: 'same-origin',
          redirect: 'error',
          priority: 'low',
        });
        if (!response.ok) throw Error('Asset unavailable');
        await response.arrayBuffer();
        return;
      }
      await new Promise((resolve, reject) => {
        const hint = document.createElement('link');
        hint.rel = kind === 'module' ? 'modulepreload' : 'preload';
        hint.as = 'script';
        hint.fetchPriority = 'low';
        hint.href = key;
        hint.onload = resolve;
        hint.onerror = reject;
        signal.addEventListener(
          'abort',
          () => {
            hint.remove();
            reject();
          },
          { once: true },
        );
        document.head.append(hint);
      });
    });
  }
}

export async function compileReadAhead(plan, node, nodes, hashNode, base) {
  if (!Array.isArray(plan) || plan.length > 5) throw Error('Invalid readAhead plan');
  const assets = [],
    seen = new Set();
  let bytes = 0;
  async function add(path, kind, selector) {
    const target = nodes.get(path);
    if (
      !target ||
      path.startsWith('/api/') ||
      path.includes('//') ||
      path.includes('..') ||
      !/^\/[\w./-]+\.m?js$/.test(path) ||
      !['next', 'module', 'script'].includes(kind) ||
      (selector && !/^[#.][\w-]+$/.test(selector))
    )
      throw Error('Only local static script entries may be warmed');
    if (seen.has(path)) return;
    seen.add(path);
    node.dependencies.add(path);
    const alias = await hashNode(path);
    if (!alias || alias === path) throw Error('Expected versioned script');
    bytes += target.bytes;
    if (bytes > 128 * 1024 || assets.length >= 6)
      throw Error('readAhead exceeds page budget');
    assets.push([base + alias.slice(1), kind, selector]);
    if (kind === 'module') {
      for (const child of target.synchronous) await add(child, kind, selector);
    }
  }
  for (const { path, kind, selector } of plan) await add(path, kind, selector);
  return ';(' + installReadAhead.toString() + ')(' + JSON.stringify(assets) + ');\n';
}
