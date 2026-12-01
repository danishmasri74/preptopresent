"use client";

import { useEffect, useSyncExternalStore } from "react";
import { type UploadState, uploader } from "./uploader";

const EMPTY: UploadState[] = [];

/** Starts this tab's uploader for the user and returns every rehearsal upload it knows about. */
export function useUploads(userId: string | null): UploadState[] {
  const u = uploader();
  useEffect(() => {
    if (userId) u.start(userId);
  }, [u, userId]);
  return useSyncExternalStore(u.subscribe, u.getSnapshot, () => EMPTY);
}
