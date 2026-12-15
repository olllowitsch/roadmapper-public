export function readPreference(key: string): string | null {
  try {
    return localStorage.getItem('roadmapper:' + key);
  } catch {
    return null;
  }
}

export function writePreference(key: string, value: string): void {
  try {
    localStorage.setItem('roadmapper:' + key, value);
  } catch {
    // Keep the current view usable when browser storage is unavailable.
  }
}
