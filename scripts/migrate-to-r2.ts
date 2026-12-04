// One-off: copies every submission file from Google Drive to R2 and points the
// database at the copies. Drive is left untouched, as the backup.
// Safe to run again: anything already on R2 is skipped.
//
// Set STORAGE=r2 on the live app BEFORE running this, so no new files land in
// Drive while it runs, then:
//   npx tsx --env-file=.env scripts/migrate-to-r2.ts          (dry run)
//   npx tsx --env-file=.env scripts/migrate-to-r2.ts --apply
import { Readable } from "node:stream";
import { and, eq } from "drizzle-orm";
import { google } from "googleapis";
import { db } from "../lib/db";
import { assignments, classes, submissionFiles, submissions } from "../lib/db/schema";
import { newFileKey, putObject, r2 } from "../lib/r2";
import { isR2Id } from "../lib/storage";
import { classFolderName } from "../lib/submissions";

const APPLY = process.argv.includes("--apply");

// shortcut: only the "oauth" Drive mode, which is what this app uses; add the
// service-account branch from lib/google/drive.ts if GOOGLE_DRIVE_MODE=shared.
const auth = new google.auth.OAuth2(
  process.env.GOOGLE_OAUTH_CLIENT_ID,
  process.env.GOOGLE_OAUTH_CLIENT_SECRET,
);
auth.setCredentials({ refresh_token: process.env.GOOGLE_OAUTH_REFRESH_TOKEN });
const drive = google.drive({ version: "v3", auth });

async function main() {
  // 1. Class folders become key prefixes.
  const classFolders = new Map<number, string>();
  for (const c of await db.select().from(classes)) {
    const key =
      c.driveFolderId && isR2Id(c.driveFolderId)
        ? c.driveFolderId
        : await r2.createFolder(classFolderName(c), r2.rootFolderId());
    classFolders.set(c.id, key);
    if (APPLY && key !== c.driveFolderId) {
      await db.update(classes).set({ driveFolderId: key }).where(eq(classes.id, c.id));
    }
  }

  // 2. Assignment folders, inside their class's.
  const itemFolders = new Map<number, string>();
  for (const a of await db.select().from(assignments)) {
    const key =
      a.driveFolderId && isR2Id(a.driveFolderId)
        ? a.driveFolderId
        : await r2.createFolder(a.title, classFolders.get(a.classId)!);
    itemFolders.set(a.id, key);
    if (APPLY && a.driveFolderId && key !== a.driveFolderId) {
      await db.update(assignments).set({ driveFolderId: key }).where(eq(assignments.id, a.id));
    }
  }

  // 3. The files themselves.
  const files = await db
    .select({
      id: submissionFiles.id,
      driveFileId: submissionFiles.driveFileId,
      driveName: submissionFiles.driveName,
      mime: submissionFiles.mime,
      size: submissionFiles.size,
      assignmentId: submissions.assignmentId,
    })
    .from(submissionFiles)
    .innerJoin(submissions, eq(submissions.id, submissionFiles.submissionId));

  const todo = files.filter((f) => f.driveFileId && !isR2Id(f.driveFileId));
  const totalMb = todo.reduce((n, f) => n + f.size, 0) / 1e6;
  console.log(`${todo.length} of ${files.length} files to copy, ${totalMb.toFixed(0)} MB.`);
  if (!APPLY) return console.log("Dry run. Add --apply to copy.");

  let done = 0;
  const failed: number[] = [];
  for (const f of todo) {
    const oldId = f.driveFileId!;
    try {
      const meta = await drive.files.get({ fileId: oldId, fields: "size" });
      const size = Number(meta.data.size);
      const res = await drive.files.get(
        { fileId: oldId, alt: "media" },
        { responseType: "stream" },
      );
      const key = newFileKey(itemFolders.get(f.assignmentId)!, f.driveName);
      await putObject(key, Readable.toWeb(res.data as Readable) as ReadableStream, size, f.mime);
      // Only if the row still points at the Drive file (not removed meanwhile).
      await db
        .update(submissionFiles)
        .set({ driveFileId: key })
        .where(and(eq(submissionFiles.id, f.id), eq(submissionFiles.driveFileId, oldId)));
      console.log(`[${++done}/${todo.length}] ${f.driveName}`);
    } catch (error) {
      failed.push(f.id);
      console.error(`FAILED file row ${f.id} (${f.driveName}):`, (error as Error).message);
    }
  }
  console.log(`Copied ${done}. Failed ${failed.length}${failed.length ? `: rows ${failed.join(", ")}` : ""}.`);
  if (failed.length) console.log("Run again to retry the failed ones.");
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
