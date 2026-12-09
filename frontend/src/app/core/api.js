export async function api(url, options = {}) {
  const opts = {
    credentials: 'same-origin',
    headers: { Accept: 'application/json', ...(options.headers || {}) },
    ...options,
  };
  if (opts.body && typeof opts.body === 'object') {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(opts.body);
  }
  const res = await fetch(url, opts);
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && window.parent && window.parent !== window) {
      try {
        window.parent.postMessage({ type: 'cicada:module:session-expired' }, window.location.origin);
      } catch {
        // Ignore postMessage errors outside host origin
      }
    }
    const err = new Error(data.detail || `Erreur HTTP ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}
