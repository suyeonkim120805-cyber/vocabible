const prefix = 'wordspace_pdf_reader:';
const listeners = new Set();

export const pdfStorage = {
  getAll() {
    return Object.entries(localStorage).flatMap(([key, value]) => {
      if (!key.startsWith(prefix)) return [];
      try {
        return [[key.slice(prefix.length), JSON.parse(value)]];
      } catch {
        return [];
      }
    });
  },

  set(key, row) {
    localStorage.setItem(prefix + key, JSON.stringify(row));
    for (const listener of listeners) listener(key, row);
  },

  remove(key) {
    localStorage.removeItem(prefix + key);
    for (const listener of listeners) listener(key, null);
  },

  subscribe(listener) {
    listeners.add(listener);
  }
};

window.addEventListener('storage', event => {
  if (event.storageArea !== localStorage) return;
  if (event.key === null) {
    for (const listener of listeners) listener(null, null);
    return;
  }
  if (!event.key.startsWith(prefix)) return;
  let row = null;
  try { row = JSON.parse(event.newValue); } catch { /* Ignore malformed stored values. */ }
  for (const listener of listeners) listener(event.key.slice(prefix.length), row);
});
