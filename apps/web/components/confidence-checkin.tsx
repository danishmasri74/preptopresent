"use client";

import { useState } from "react";
import { recordCheckin } from "@/app/projects/[id]/rehearse/actions";
import { FormError } from "@/components/form";
import { cn } from "@/lib/utils";

const CONFIDENCE = [1, 2, 3, 4, 5];

/** Post-session confidence (spec §5.3), asked while feedback is prepared. */
export function ConfidenceCheckin({
  sessionId,
  preConfidence,
  initial = null,
}: {
  sessionId: string;
  preConfidence: number | null;
  initial?: number | null;
}) {
  const [confidence, setConfidence] = useState<number | null>(initial);
  const [error, setError] = useState<string | null>(null);

  async function choose(n: number) {
    setConfidence(n);
    setError(null);
    const saved = await recordCheckin({ sessionId, confidence: n });
    if (!saved.ok) setError(saved.message);
  }

  return (
    <section className="rounded-[20px] border border-border bg-card p-7" aria-labelledby="feel-now">
      <h2 id="feel-now" className="pb-1.5 text-lg font-bold">
        How do you feel now?
      </h2>
      {preConfidence ? (
        <p className="pb-4 text-sm text-muted-foreground">
          You felt {preConfidence}/5 before you started.
        </p>
      ) : null}
      <div
        className="grid grid-cols-5 gap-2"
        role="group"
        aria-label="Confidence now, 1 very nervous to 5 very confident"
      >
        {CONFIDENCE.map((n) => (
          <button
            key={n}
            type="button"
            aria-pressed={confidence === n}
            onClick={() => void choose(n)}
            className={cn(
              "min-h-[52px] rounded-xl border border-border bg-card text-[17px] font-bold hover:border-primary focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none",
              confidence === n && "border-2 border-primary bg-accent text-accent-foreground",
            )}
          >
            {n}
          </button>
        ))}
      </div>
      <div className="flex justify-between pt-2 text-xs text-muted-foreground">
        <span>Very nervous</span>
        <span>Very confident</span>
      </div>
      <div className="pt-3" aria-live="polite">
        {confidence !== null && !error ? (
          <p className="text-sm text-muted-foreground">
            Thanks. We&apos;ll track how this changes.
          </p>
        ) : null}
        <FormError message={error} />
      </div>
    </section>
  );
}
