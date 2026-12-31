// A navigation fetch must keep its original mode for the gateway. Passing a
// signal via fetch(request, init) can turn it into an ordinary same-origin read.
export async function withIdleLimit(pending) {
  let timer;
  try {
    return await Promise.race([
      pending,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function readPage(response, signal) {
  const reader = response.body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener('abort', cancel, { once: true });
  const decoder = new TextDecoder();
  let html = '';
  try {
    for (;;) {
      const chunk = await withIdleLimit(reader.read());
      signal?.throwIfAborted();
      if (!chunk) {
        cancel();
        throw new Error('Navigation stalled');
      }
      if (chunk.done) return html + decoder.decode();
      html += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
}
