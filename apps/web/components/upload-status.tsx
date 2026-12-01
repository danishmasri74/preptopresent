"use client";

import { useEffect, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import type { UploadState } from "@/lib/recording/uploader";
import { uploader } from "@/lib/recording/uploader";
import { useUploads } from "@/lib/recording/use-uploads";
import { UploadMessage } from "./upload-message";

/**
 * Background upload status for rehearsal recordings (F-31), on every signed-in page. Resumes
 * uploads left over from an earlier visit, says when a recording is waiting for the connection,
 * and tells the student when it has finished uploading.
 */
export function UploadStatus() {
  const [userId, setUserId] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    // Read from the local session (no network): only needed to pick this user's recordings.
    void createClient()
      .auth.getSession()
      .then(({ data }) => {
        if (active) setUserId(data.session?.user.id ?? null);
      });
    return () => {
      active = false;
    };
  }, []);

  const uploads = useUploads(userId).filter((u) => !u.recording && u.phase !== "discarded");
  return <UploadCards uploads={uploads} onDismiss={(id) => uploader().dismiss(id)} />;
}

export function UploadCards({
  uploads,
  onDismiss,
  onRetry = (id) => void uploader().process(id),
}: {
  uploads: UploadState[];
  onDismiss: (sessionId: string) => void;
  onRetry?: (sessionId: string) => void;
}) {
  // Finished notes clear themselves after a few seconds.
  useEffect(() => {
    const done = uploads.filter((u) => u.phase === "done");
    if (!done.length) return;
    const t = setTimeout(() => done.forEach((u) => onDismiss(u.sessionId)), 8000);
    return () => clearTimeout(t);
  }, [uploads, onDismiss]);

  if (!uploads.length) return null;
  return (
    <div className="fixed right-6 bottom-6 z-30 flex w-[340px] flex-col gap-2">
      {uploads.map((u) => (
        <div
          key={u.sessionId}
          role="status"
          className="flex flex-col gap-1.5 rounded-[14px] border border-border bg-card p-4 text-sm shadow-[0_4px_16px_rgba(20,20,30,0.08)]"
        >
          <UploadMessage upload={u} />
          {u.phase === "error" ? (
            <button
              type="button"
              onClick={() => onRetry(u.sessionId)}
              className="inline-flex min-h-11 items-center self-start font-semibold text-primary"
            >
              Try again now
            </button>
          ) : null}
          {u.phase === "done" ? (
            <button
              type="button"
              onClick={() => onDismiss(u.sessionId)}
              className="inline-flex min-h-11 items-center self-start font-semibold text-primary"
            >
              Dismiss
            </button>
          ) : null}
        </div>
      ))}
    </div>
  );
}
