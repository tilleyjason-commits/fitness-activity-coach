/** Lets other open tabs know that this user's profile was saved. */
const keyFor = (userId: string) => `fac-profile-saved-v1:${userId}`;

export function announceProfileSaved(userId: string): void {
  try {
    localStorage.setItem(keyFor(userId), String(Date.now()));
  } catch {
    // Storage blocked or full: the save counts, other tabs just learn of it later.
  }
}

/** Runs `onSaved` when another tab saved this user's profile. */
export function subscribeToProfileSaves(userId: string, onSaved: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === keyFor(userId)) onSaved();
  };
  window.addEventListener('storage', onStorage);
  return () => window.removeEventListener('storage', onStorage);
}
