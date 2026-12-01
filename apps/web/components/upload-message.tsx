import type { UploadState } from "@/lib/recording/uploader";
import { formatMegabytes } from "@/lib/recording/format";

/** What a rehearsal's background upload is doing, in plain words (F-31). */
export function UploadMessage({ upload }: { upload: UploadState }) {
  const left = upload.pendingBytes > 0 ? ` · ${formatMegabytes(upload.pendingBytes)} left` : "";
  switch (upload.phase) {
    case "done":
      return (
        <>
          <p className="font-semibold">Rehearsal uploaded</p>
          <p className="text-muted-foreground">Your recording is saved to your account.</p>
        </>
      );
    case "offline":
      return (
        <>
          <p className="font-semibold">Waiting for your connection</p>
          <p className="text-muted-foreground">
            Your recording is safe on this device and uploads by itself when you&apos;re back online
            {left}.
          </p>
        </>
      );
    case "error":
      return (
        <>
          <p className="font-semibold text-attention-foreground">Upload is having trouble</p>
          <p className="text-muted-foreground">
            Your recording is safe on this device. We&apos;ll keep trying{left}.
          </p>
        </>
      );
    case "discarded":
      return <p className="text-muted-foreground">Short rehearsal not kept.</p>;
    default:
      return (
        <>
          <p className="flex items-center gap-2 font-semibold">
            <span
              aria-hidden="true"
              className="size-3.5 animate-spin rounded-full border-2 border-accent border-t-primary motion-reduce:animate-none"
            />
            Uploading your rehearsal
          </p>
          <p className="text-muted-foreground">
            {upload.phase === "retrying" ? "Connection dropped, retrying" : "Keep this tab open"}
            {left}. If you close it, we&apos;ll finish next time you open PrepToPresent.
          </p>
        </>
      );
  }
}
