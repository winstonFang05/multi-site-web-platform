// The settings screen and the coordinator share this snapshot. Reading it
// never authorizes a download or marks a file as verified.
export const jobKey = 'wf-preload-job-v1';
export const snapshotLock = jobKey + ':snapshot';
export const reportKey = 'demo-browser-cache-last-all';
// Single-use manifest reads are scoped to a frame, never to an account.
export const manifestWindowMs = 15000;
export const automaticKey = 'website-cache-automatic';
export const resumable = (job) => job && (!job.done || job.failed);

export function currentJob() {
  try {
    const job = JSON.parse(localStorage.getItem(jobKey));
    if (job && Date.now() - job.started < 7 * 86400000) return job;
  } catch {}
}

export function storeJob(job) {
  localStorage.setItem(jobKey, JSON.stringify(job));
}

// One timeline drives both the inline meter and the floating indicator.
// Changing from a site count to a byte count cannot rewind the display.
export function createPreloadProgress(paint, reset, finish) {
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let id, frame, state, target, shown;
  function cancel() {
    cancelAnimationFrame(frame);
    id = undefined;
  }
  function update(job) {
    const key = job.id || job.started;
    state = job;
    if (key !== id) {
      cancel();
      id = key;
      shown = target = 0;
      reset?.();
    }
    const complete = job.done && (job.report?.complete ?? job.failed === false);
    const percent = Number.isFinite(job.percent) ? job.percent : 0;
    const next = complete ? 100 : Math.max(target, Math.min(99, percent));
    if (next === target) {
      paint(shown, state);
      return;
    }
    target = next;
    cancelAnimationFrame(frame);
    const start = performance.now(),
      from = shown;
    const duration = complete ? 80 : Math.min(160, 60 + (target - from) * 2);
    function advance(now) {
      const instant = reduced.matches || (complete && state.received === 0);
      const t = instant ? 1 : Math.max(0, Math.min(1, (now - start) / duration));
      shown = t === 1 ? target : from + (target - from) * t * (2 - t);
      paint(shown, state);
      if (t < 1) frame = requestAnimationFrame(advance);
      else if (complete) finish?.();
    }
    advance(start);
  }
  return { update, cancel };
}
