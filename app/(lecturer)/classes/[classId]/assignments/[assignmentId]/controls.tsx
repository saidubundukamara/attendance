"use client";

import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { ConfirmButton } from "@/components/ui/confirm-button";
import { inputClass } from "@/components/ui/field";
import { Refresh } from "@/components/ui/icons";
import {
  allowAddingFiles,
  deleteAssignment,
  removeSubmissionAction,
  resyncSubmissionsSheet,
  setAssignmentOpen,
} from "@/lib/actions/assignments";

export function OpenToggle({ id, open }: { id: number; open: boolean }) {
  const [pending, start] = useTransition();
  if (open) {
    return (
      <ConfirmButton
        label="Close submissions"
        question="Stop accepting submissions?"
        confirmLabel="Close"
        pendingLabel="Closing…"
        pending={pending}
        size="sm"
        onConfirm={() => start(() => setAssignmentOpen(id, false))}
      />
    );
  }
  return (
    <Button
      size="sm"
      variant="secondary"
      disabled={pending}
      onClick={() => start(() => setAssignmentOpen(id, true))}
    >
      {pending ? "Reopening…" : "Reopen submissions"}
    </Button>
  );
}

export function DeleteButton({ id }: { id: number }) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="flex flex-wrap items-center gap-3">
      <ConfirmButton
        label="Delete item"
        question="Delete this item?"
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        pending={pending}
        size="sm"
        onConfirm={() =>
          start(async () => {
            const result = await deleteAssignment(id);
            if (result) setError(result.error);
          })
        }
      />
      {error && <p className="text-sm text-danger">{error}</p>}
    </div>
  );
}

// Asks first; only the confirm press removes anything.
export function RemoveSubmissionButton({
  submissionId,
  question,
}: {
  submissionId: number;
  question: string;
}) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="mt-2 flex flex-wrap items-center justify-end gap-3">
      <ConfirmButton
        label="Remove"
        question={question}
        confirmLabel="Remove"
        pendingLabel="Removing…"
        pending={pending}
        size="sm"
        onConfirm={() =>
          start(async () => {
            const result = await removeSubmissionAction(submissionId);
            if (result) setError(result.error);
          })
        }
      />
      {error && <p className="text-sm text-danger">{error}</p>}
    </div>
  );
}

// Lets the students on a submission add files they left out, until a time
// the lecturer picks; or, once allowed, says until when with a Stop button.
export function AddFilesControl({
  submissionId,
  until,
  defaultValue,
  timeZone,
}: {
  submissionId: number;
  // "Fri 4 Dec, 23:59" while allowed, formatted on the server; else null.
  until: string | null;
  // The suggested end as a datetime-local value.
  defaultValue: string;
  timeZone: string;
}) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState(defaultValue);
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const save = (next: string | null) =>
    start(async () => {
      const result = await allowAddingFiles(submissionId, next);
      setError(result?.error ?? null);
      if (!result) setOpen(false);
    });

  return (
    <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
      {until ? (
        <>
          <span className="text-sm text-accent-strong">
            Can add files until {until}
          </span>
          <Button
            size="sm"
            variant="secondary"
            disabled={pending}
            onClick={() => save(null)}
          >
            {pending ? "Stopping…" : "Stop"}
          </Button>
        </>
      ) : open ? (
        <form
          className="flex flex-wrap items-center justify-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            save(value);
          }}
        >
          <label htmlFor={`add-until-${submissionId}`} className="text-sm">
            Add files until <span className="text-muted">({timeZone})</span>
          </label>
          <input
            id={`add-until-${submissionId}`}
            type="datetime-local"
            required
            value={value}
            onChange={(e) => setValue(e.target.value)}
            className={inputClass}
          />
          <Button type="submit" size="sm" disabled={pending}>
            {pending ? "Saving…" : "Allow"}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={pending}
            onClick={() => setOpen(false)}
          >
            Cancel
          </Button>
        </form>
      ) : (
        <Button size="sm" variant="secondary" onClick={() => setOpen(true)}>
          Let them add files
        </Button>
      )}
      {error && <p className="basis-full text-sm text-danger">{error}</p>}
    </div>
  );
}

export function ResyncButton({ classId }: { classId: number }) {
  const [pending, start] = useTransition();
  const [result, setResult] = useState<{ ok: boolean; message: string }>();
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Button
        size="sm"
        variant="secondary"
        disabled={pending}
        onClick={() =>
          start(async () => setResult(await resyncSubmissionsSheet(classId)))
        }
      >
        <Refresh className={`size-3.5 ${pending ? "animate-spin" : ""}`} />
        {pending ? "Updating…" : "Update sheet"}
      </Button>
      {result && (
        <p
          role="status"
          className={`text-sm ${result.ok ? "text-accent-strong" : "text-danger"}`}
        >
          {result.message}
        </p>
      )}
    </div>
  );
}
