// Close a stalled slot before the observer gives up, including after headers.
// A slow but advancing stream should never restart at a fixed wall-clock age.
export async function transferFile(url, next, mode, consume, audit) {
  const controller = new AbortController();
  let timer;
  const pulse = () => {
    clearTimeout(timer);
    timer = setTimeout(
      () => controller.abort(new DOMException('Idle timeout', 'TimeoutError')),
      15000,
    );
  };
  pulse();
  try {
    const request = fetch;
    const response = await request(
      url,
      {
        priority: 'low',
        cache: audit && mode !== 'no-store' ? 'reload' : mode,
        credentials: 'same-origin',
        redirect: 'error',
        signal: controller.signal,
      },
      next,
    );
    pulse();
    const result = await consume(response, pulse);
    if (audit) {
      audit.responses++;

      const external = response.headers.has('cf-ray');
      if (external) audit.external++;
      if (audit.stamp)
        result.headers.set('x-wf-transfer', audit.stamp + (external ? '.wan' : '.other'));
    }
    return result;
  } finally {
    clearTimeout(timer);
  }
}

// Only a resumed measurement can reuse its own writes. This per-origin tag
// is stored atomically with the verified body and never sent to the server.
export async function checkpoint(meta, url, id) {
  const previous = await meta.match(url);
  const row = previous && (await previous.json());
  if (row?.id === id && row?.stamp) return { stamp: row.stamp, resume: true };
  const stamp = crypto.randomUUID();
  await meta.put(url, Response.json({ id, stamp }));
  return { stamp, resume: false };
}
