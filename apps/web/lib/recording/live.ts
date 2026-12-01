/**
 * Which rehearsals are being recorded right now. A tab holds a Web Lock for as long as it records,
 * so another tab (or this one after a crash and reload) can tell a live recording from one whose
 * tab went away. Browsers without the Web Locks API fall back to this tab's own list.
 */
export const recordingLockName = (sessionId: string) => `ptp-recording-${sessionId}`;

const liveHere = new Set<string>();

export function markRecordingLive(sessionId: string, live: boolean) {
  if (live) liveHere.add(sessionId);
  else liveHere.delete(sessionId);
}

export function isLiveHere(sessionId: string): boolean {
  return liveHere.has(sessionId);
}

/**
 * Takes the recording lock and keeps it until the returned function is called (or the tab dies).
 */
export async function holdRecordingLock(sessionId: string): Promise<() => void> {
  markRecordingLive(sessionId, true);
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  let release: () => void = () => {};
  if (locks) {
    await new Promise<void>((acquired) => {
      void locks.request(
        recordingLockName(sessionId),
        () =>
          new Promise<void>((done) => {
            release = done;
            acquired();
          }),
      );
    });
  }
  return () => {
    markRecordingLive(sessionId, false);
    release();
  };
}
