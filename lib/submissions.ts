// Assignment submission rules. No HTTP here: the route handlers pass in what
// they read from the request and turn the returned code into a response.
// Drive is passed in so the rules can be tested without the network.
import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { Db } from "@/lib/db/client";
import {
  assignments,
  classes,
  enrollments,
  students,
  submissionFiles,
  submissionMembers,
  submissions,
} from "@/lib/db/schema";
import type { DriveIo } from "@/lib/google/drive";
import { acceptsSubmissions, closedByCutoff } from "@/lib/late-window";
import { isRateLimited, recordHit } from "@/lib/ratelimit";
import { isValidStudentId, normalizeStudentId } from "@/lib/sheets/parse";
import { expandStudentId } from "@/lib/student-id";
import {
  ALLOWED_TYPES,
  type AllowedExtension,
  checkFiles,
  cleanFileName,
  fileExtension,
  type FileMeta,
  groupMatesNeeded,
} from "@/lib/submission-files";

export type SubmitCode =
  | "OK"
  | "NOT_FOUND"
  | "INVALID_ID"
  | "NO_ASSIGNMENT"
  | "CLOSED"
  | "ALREADY_SUBMITTED"
  | "BAD_GROUP"
  | "MEMBER_TAKEN"
  | "BAD_FILE"
  | "EXPIRED"
  | "UPLOAD_FAILED"
  | "NOT_ALLOWED"
  | "RATE_LIMITED";

// Time allowed between starting an upload and confirming it. Lateness is
// judged at the start, so this stops a start "reserving" an on-time slot.
export const UPLOAD_WINDOW_MS = 3 * 60 * 60 * 1000;

// A whole class usually shares one public IP on campus Wi-Fi, so this only
// stops scripted guessing, not a room of students submitting together.
const IP_LIMIT = 120;
const IP_WINDOW_MS = 60 * 1000;

export function classFolderName(cls: {
  code: string;
  moduleName: string | null;
}): string {
  return cls.moduleName ? `${cls.code} - ${cls.moduleName}` : cls.code;
}

// Folder the assignment's files go into, created on first use. Two students
// arriving together may both create one; the first to be saved is used.
export async function ensureAssignmentFolder(
  db: Db,
  drive: DriveIo,
  assignmentId: number,
): Promise<string> {
  const row = await db
    .select({
      title: assignments.title,
      folderId: assignments.driveFolderId,
      classId: classes.id,
      classFolderId: classes.driveFolderId,
      code: classes.code,
      moduleName: classes.moduleName,
    })
    .from(assignments)
    .innerJoin(classes, eq(classes.id, assignments.classId))
    .where(eq(assignments.id, assignmentId))
    .get();
  if (!row) throw new Error(`Assignment ${assignmentId} not found.`);
  if (row.folderId) return row.folderId;

  let classFolderId = row.classFolderId;
  if (!classFolderId) {
    const created = await drive.createFolder(
      classFolderName(row),
      drive.rootFolderId(),
    );
    await db
      .update(classes)
      .set({ driveFolderId: created })
      .where(and(eq(classes.id, row.classId), isNull(classes.driveFolderId)))
      .run();
    classFolderId =
      (
        await db
          .select({ id: classes.driveFolderId })
          .from(classes)
          .where(eq(classes.id, row.classId))
          .get()
      )?.id ?? created;
  }

  const created = await drive.createFolder(row.title, classFolderId);
  await db
    .update(assignments)
    .set({ driveFolderId: created })
    .where(
      and(eq(assignments.id, assignmentId), isNull(assignments.driveFolderId)),
    )
    .run();
  return (
    (
      await db
        .select({ id: assignments.driveFolderId })
        .from(assignments)
        .where(eq(assignments.id, assignmentId))
        .get()
    )?.id ?? created
  );
}

function limited(ip: string, now: number): boolean {
  const key = `submit:ip:${ip}`;
  if (isRateLimited(key, IP_LIMIT, IP_WINDOW_MS, now)) return true;
  recordHit(key, IP_WINDOW_MS, now);
  return false;
}

type EnrolledStudent = { id: number; studentId: string; name: string };

async function findEnrolledStudent(
  db: Db,
  classId: number,
  studentIdRaw: string | null,
): Promise<EnrolledStudent | "INVALID_ID" | "NOT_FOUND"> {
  // Students type only the last four digits; everything below uses the full ID.
  const enteredId = expandStudentId(
    normalizeStudentId(studentIdRaw ?? "").slice(0, 32),
  );
  if (!isValidStudentId(enteredId)) return "INVALID_ID";
  const student = await db
    .select({
      id: students.id,
      studentId: students.studentId,
      name: students.name,
    })
    .from(enrollments)
    .innerJoin(students, eq(students.id, enrollments.studentId))
    .where(
      and(
        eq(enrollments.classId, classId),
        eq(enrollments.active, true),
        eq(students.studentId, enteredId),
      ),
    )
    .get();
  return student ?? "NOT_FOUND";
}

// Who among `studentRowIds` is already covered by a finished submission for
// the item, with the name of whoever submitted for them.
async function alreadyCovered(
  db: Pick<Db, "select">,
  assignmentId: number,
  studentRowIds: number[],
) {
  if (studentRowIds.length === 0) return [];
  const rows = await db
    .select({
      studentId: submissionMembers.studentId,
      name: students.name,
      submittedBy: submissions.studentId,
    })
    .from(submissionMembers)
    .innerJoin(submissions, eq(submissions.id, submissionMembers.submissionId))
    .innerJoin(students, eq(students.id, submissionMembers.studentId))
    .where(
      and(
        eq(submissionMembers.assignmentId, assignmentId),
        eq(submissions.status, "COMPLETE"),
        inArray(submissionMembers.studentId, studentRowIds),
      ),
    )
    .all();
  const submitters = await namesOf(
    db,
    rows.map((r) => r.submittedBy),
  );
  return rows.map((r) => ({
    ...r,
    submittedByName: submitters.get(r.submittedBy) ?? "",
  }));
}

async function namesOf(db: Pick<Db, "select">, ids: number[]) {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map<number, string>();
  const rows = await db
    .select({ id: students.id, name: students.name })
    .from(students)
    .where(inArray(students.id, unique))
    .all();
  return new Map(rows.map((r) => [r.id, r.name]));
}

function takenMessage(taken: { name: string; submittedByName: string }[]) {
  const [first] = taken;
  return `${first.name} has already been submitted for by ${first.submittedByName}.`;
}

// A file on a submission; `addedAt` is set when it was added after the
// hand-in, when the lecturer let the student add files.
export type SubmittedFile = { name: string; addedAt: number | null };

// The files on these submissions, oldest first. Rows still being added have
// no Drive file yet and are skipped, so a half-finished addition never shows.
async function confirmedFiles(db: Pick<Db, "select">, submissionIds: number[]) {
  if (submissionIds.length === 0) return [];
  return await db
    .select({
      submissionId: submissionFiles.submissionId,
      name: submissionFiles.originalName,
      addedAt: submissionFiles.addedAt,
    })
    .from(submissionFiles)
    .where(
      and(
        inArray(submissionFiles.submissionId, submissionIds),
        isNotNull(submissionFiles.driveFileId),
      ),
    )
    .orderBy(asc(submissionFiles.id))
    .all();
}

async function filesOf(db: Db, submissionId: number): Promise<SubmittedFile[]> {
  return (await confirmedFiles(db, [submissionId])).map(({ name, addedAt }) => ({
    name,
    addedAt,
  }));
}

export type StudentItem = {
  id: number;
  title: string;
  kind: "ASSIGNMENT" | "CLASSWORK" | "PROJECT";
  instructions: string | null;
  dueAt: number;
  // False once closed, by the lecturer or by the late-work cutoff.
  open: boolean;
  // When late work stops being taken; null when it never stops by itself.
  closesAt: number | null;
  // True when the cutoff closed it, not the lecturer.
  closedByCutoff: boolean;
  groupWork: boolean;
  maxGroupSize: number | null;
  submission: {
    late: boolean;
    submittedAt: number;
    files: SubmittedFile[];
    // Until when the lecturer lets them add files they left out, or null.
    addFilesUntil: number | null;
    // Null when the student submitted it themselves.
    submittedBy: string | null;
    // Everyone the submission covers, the submitter first.
    members: string[];
  } | null;
};

export type LookupResult =
  | {
      code: "OK";
      student: { name: string; studentId: string };
      items: StudentItem[];
    }
  | { code: "NOT_FOUND" | "INVALID_ID" | "RATE_LIMITED" };

// The student's name and every item for the class with their status.
export async function lookupStudent(
  db: Db,
  input: { classId: number; studentIdRaw: string | null; ip: string },
  now: number = Date.now(),
): Promise<LookupResult> {
  if (limited(input.ip, now)) return { code: "RATE_LIMITED" };
  const student = await findEnrolledStudent(
    db,
    input.classId,
    input.studentIdRaw,
  );
  if (typeof student === "string") return { code: student };

  const items = await db
    .select({
      id: assignments.id,
      title: assignments.title,
      kind: assignments.kind,
      instructions: assignments.instructions,
      dueAt: assignments.dueAt,
      open: assignments.open,
      closesAt: assignments.closesAt,
      groupWork: assignments.groupWork,
      maxGroupSize: assignments.maxGroupSize,
    })
    .from(assignments)
    .where(eq(assignments.classId, input.classId))
    .orderBy(asc(assignments.dueAt), asc(assignments.id))
    .all();

  // Through the members table, so work a group mate handed in counts.
  const done = items.length
    ? await db
        .select({
          submissionId: submissions.id,
          assignmentId: submissions.assignmentId,
          submittedBy: submissions.studentId,
          late: submissions.late,
          submittedAt: submissions.submittedAt,
          addFilesUntil: submissions.addFilesUntil,
        })
        .from(submissionMembers)
        .innerJoin(
          submissions,
          eq(submissions.id, submissionMembers.submissionId),
        )
        .where(
          and(
            eq(submissionMembers.studentId, student.id),
            eq(submissions.status, "COMPLETE"),
            inArray(
              submissions.assignmentId,
              items.map((item) => item.id),
            ),
          ),
        )
        .all()
    : [];
  const files = await confirmedFiles(
    db,
    done.map((d) => d.submissionId),
  );
  const members = done.length
    ? await db
        .select({
          submissionId: submissionMembers.submissionId,
          studentId: students.id,
          name: students.name,
        })
        .from(submissionMembers)
        .innerJoin(students, eq(students.id, submissionMembers.studentId))
        .where(
          inArray(
            submissionMembers.submissionId,
            done.map((d) => d.submissionId),
          ),
        )
        .orderBy(asc(submissionMembers.id))
        .all()
    : [];

  return {
    code: "OK",
    student: { name: student.name, studentId: student.studentId },
    items: items.map((item) => {
      const sub = done.find((d) => d.assignmentId === item.id);
      return {
        ...item,
        open: acceptsSubmissions(item, now),
        closedByCutoff: closedByCutoff(item, now),
        submission: sub
          ? {
              late: sub.late,
              submittedAt: sub.submittedAt ?? 0,
              files: files
                .filter((f) => f.submissionId === sub.submissionId)
                .map(({ name, addedAt }) => ({ name, addedAt })),
              addFilesUntil: sub.addFilesUntil,
              submittedBy:
                sub.submittedBy === student.id
                  ? null
                  : (members.find(
                      (m) =>
                        m.submissionId === sub.submissionId &&
                        m.studentId === sub.submittedBy,
                    )?.name ?? null),
              members: members
                .filter((m) => m.submissionId === sub.submissionId)
                .map((m) => m.name),
            }
          : null,
      };
    }),
  };
}

export type MemberResult =
  | { code: "OK"; member: { studentId: string; name: string } }
  | {
      code:
        | "NOT_FOUND"
        | "INVALID_ID"
        | "RATE_LIMITED"
        | "NO_ASSIGNMENT"
        | "BAD_GROUP"
        | "MEMBER_TAKEN";
      message?: string;
    };

// A group mate the submitter is adding, checked as they type them in so
// the name can be confirmed on screen. Checked again when they submit.
export async function lookupMember(
  db: Db,
  input: {
    classId: number;
    assignmentId: number;
    submitterRaw: string | null;
    memberRaw: string | null;
    ip: string;
  },
  now: number = Date.now(),
): Promise<MemberResult> {
  if (limited(input.ip, now)) return { code: "RATE_LIMITED" };
  const assignment = await db
    .select({ groupWork: assignments.groupWork })
    .from(assignments)
    .where(
      and(
        eq(assignments.id, input.assignmentId),
        eq(assignments.classId, input.classId),
      ),
    )
    .get();
  if (!assignment) return { code: "NO_ASSIGNMENT" };
  if (!assignment.groupWork) {
    return { code: "BAD_GROUP", message: "This item is not group work." };
  }
  const member = await findEnrolledStudent(db, input.classId, input.memberRaw);
  if (typeof member === "string") return { code: member };
  const submitter = await findEnrolledStudent(
    db,
    input.classId,
    input.submitterRaw,
  );
  if (typeof submitter !== "string" && submitter.id === member.id) {
    return { code: "BAD_GROUP", message: "You're already in the group." };
  }
  const taken = await alreadyCovered(db, input.assignmentId, [member.id]);
  if (taken.length) {
    return { code: "MEMBER_TAKEN", message: takenMessage(taken) };
  }
  return {
    code: "OK",
    member: { studentId: member.studentId, name: member.name },
  };
}

export type StartInput = {
  classId: number;
  studentIdRaw: string | null;
  assignmentId: number;
  // Group mates' IDs as typed (last four digits), not the submitter's.
  memberIdsRaw?: string[];
  files: FileMeta[];
  origin: string;
  ip: string;
  userAgent: string;
};

export type StartResult =
  | {
      code: "OK";
      submissionId: number;
      token: string;
      late: boolean;
      uploads: { fileId: number; uploadUrl: string }[];
    }
  | { code: Exclude<SubmitCode, "OK">; message?: string };

// The submitter's group mates, each checked: in the class, listed once, not
// the submitter, within the size limit and not already handed in for.
async function resolveGroup(
  db: Db,
  assignment: { id: number; groupWork: boolean; maxGroupSize: number | null },
  submitter: EnrolledStudent,
  input: StartInput,
): Promise<EnrolledStudent[] | { code: "BAD_GROUP" | "MEMBER_TAKEN"; message: string }> {
  const raws = (input.memberIdsRaw ?? []).slice(0, 50);
  if (!assignment.groupWork) {
    return raws.length === 0
      ? []
      : { code: "BAD_GROUP", message: "This item is not group work." };
  }
  const needed = groupMatesNeeded(assignment.maxGroupSize);
  if (raws.length < needed) {
    return {
      code: "BAD_GROUP",
      message: `Add at least ${needed} group members before you submit.`,
    };
  }
  const max = assignment.maxGroupSize ?? Infinity;
  if (raws.length + 1 > max) {
    return {
      code: "BAD_GROUP",
      message: `Groups for this item are at most ${max}, including you.`,
    };
  }
  const members: EnrolledStudent[] = [];
  for (const raw of raws) {
    const found = await findEnrolledStudent(db, input.classId, raw);
    if (typeof found === "string") {
      return {
        code: "BAD_GROUP",
        message: `No student with the ID ending ${raw} is in this class.`,
      };
    }
    if (found.id === submitter.id) {
      return { code: "BAD_GROUP", message: "You're already in the group." };
    }
    if (members.some((m) => m.id === found.id)) {
      return { code: "BAD_GROUP", message: `${found.name} is listed twice.` };
    }
    members.push(found);
  }
  const taken = await alreadyCovered(
    db,
    assignment.id,
    members.map((m) => m.id),
  );
  if (taken.length) return { code: "MEMBER_TAKEN", message: takenMessage(taken) };
  return members;
}

// What each file will be called in Drive: after the student, so the
// lecturer can tell whose it is in the folder.
function planFiles(student: EnrolledStudent, files: FileMeta[]) {
  return files.map((file) => {
    const originalName = cleanFileName(file.name);
    const ext = fileExtension(originalName) as AllowedExtension;
    return {
      originalName,
      driveName: `${student.studentId} - ${student.name} - ${originalName}`,
      mime: ALLOWED_TYPES[ext],
      size: file.size,
    };
  });
}

// One Drive upload per file into the item's folder, or null when Drive
// could not be reached.
async function openUploads(
  db: Db,
  drive: DriveIo,
  assignmentId: number,
  planned: ReturnType<typeof planFiles>,
  origin: string,
): Promise<string[] | null> {
  try {
    const folderId = await ensureAssignmentFolder(db, drive, assignmentId);
    return await Promise.all(
      planned.map((file) =>
        drive.createUploadSession({
          name: file.driveName,
          mime: file.mime,
          size: file.size,
          parentId: folderId,
          origin,
        }),
      ),
    );
  } catch (error) {
    console.error("Could not start Drive upload", error);
    return null;
  }
}

export async function startSubmission(
  db: Db,
  drive: DriveIo,
  input: StartInput,
  now: number = Date.now(),
): Promise<StartResult> {
  if (limited(input.ip, now)) return { code: "RATE_LIMITED" };

  const student = await findEnrolledStudent(
    db,
    input.classId,
    input.studentIdRaw,
  );
  if (typeof student === "string") return { code: student };

  const assignment = await db
    .select()
    .from(assignments)
    .where(
      and(
        eq(assignments.id, input.assignmentId),
        eq(assignments.classId, input.classId),
      ),
    )
    .get();
  if (!assignment) return { code: "NO_ASSIGNMENT" };
  if (!acceptsSubmissions(assignment, now)) return { code: "CLOSED" };

  // Covers a group mate having submitted for them, too.
  if ((await alreadyCovered(db, assignment.id, [student.id])).length) {
    return { code: "ALREADY_SUBMITTED" };
  }

  const group = await resolveGroup(db, assignment, student, input);
  if ("code" in group) return group;
  const memberIds = [student.id, ...group.map((m) => m.id)];

  const problem = checkFiles(input.files);
  if (problem) return { code: "BAD_FILE", message: problem };

  const planned = planFiles(student, input.files);
  const uploadUrls = await openUploads(db, drive, assignment.id, planned, input.origin);
  if (!uploadUrls) return { code: "UPLOAD_FAILED" };

  const token = randomUUID();
  const userAgent = input.userAgent.slice(0, 300);

  type Saved =
    | { code: Exclude<SubmitCode, "OK">; message?: string }
    | { code: "OK"; submissionId: number; late: boolean; fileIds: number[] };
  const saved = await db.transaction(async (tx): Promise<Saved> => {
    // The lecturer may have closed, deleted or changed the item while Drive
    // was being set up. The transaction holds the write lock, so the item
    // read here is the one the row is saved against.
    const fresh = await tx
      .select({
        open: assignments.open,
        dueAt: assignments.dueAt,
        closesAt: assignments.closesAt,
        groupWork: assignments.groupWork,
        maxGroupSize: assignments.maxGroupSize,
      })
      .from(assignments)
      .where(eq(assignments.id, assignment.id))
      .get();
    if (!fresh) return { code: "NO_ASSIGNMENT" };
    if (!acceptsSubmissions(fresh, now)) return { code: "CLOSED" };
    if (group.length > 0 && !fresh.groupWork) {
      return { code: "BAD_GROUP", message: "This item is not group work." };
    }
    if (memberIds.length > (fresh.maxGroupSize ?? Infinity)) {
      return {
        code: "BAD_GROUP",
        message: `Groups for this item are at most ${fresh.maxGroupSize}, including you.`,
      };
    }
    const late = now > fresh.dueAt;

    // A PENDING row from an earlier, unfinished try is taken over; a
    // COMPLETE one is left alone and nothing comes back.
    const row = await tx
      .insert(submissions)
      .values({
        assignmentId: assignment.id,
        studentId: student.id,
        status: "PENDING",
        uploadToken: token,
        startedAt: now,
        late,
        ip: input.ip,
        userAgent,
      })
      .onConflictDoUpdate({
        target: [submissions.assignmentId, submissions.studentId],
        set: { uploadToken: token, startedAt: now, late, ip: input.ip, userAgent },
        setWhere: eq(submissions.status, "PENDING"),
      })
      .returning({ id: submissions.id })
      .get();
    if (!row) return { code: "ALREADY_SUBMITTED" };
    await tx
      .delete(submissionFiles)
      .where(eq(submissionFiles.submissionId, row.id))
      .run();
    await tx
      .delete(submissionMembers)
      .where(eq(submissionMembers.submissionId, row.id))
      .run();
    await tx
      .insert(submissionMembers)
      .values(
        memberIds.map((studentId) => ({
          submissionId: row.id,
          assignmentId: assignment.id,
          studentId,
        })),
      )
      .run();
    const fileRows = await tx
      .insert(submissionFiles)
      .values(planned.map((file) => ({ submissionId: row.id, ...file })))
      .returning({ id: submissionFiles.id })
      .all();
    return {
      code: "OK",
      submissionId: row.id,
      late,
      fileIds: fileRows.map((f) => f.id),
    };
  });
  if (saved.code !== "OK") return saved;

  return {
    code: "OK",
    submissionId: saved.submissionId,
    token,
    late: saved.late,
    uploads: saved.fileIds.map((fileId, i) => ({
      fileId,
      uploadUrl: uploadUrls[i],
    })),
  };
}

export type CompleteInput = {
  submissionId: number;
  token: string;
  uploads: { fileId: number; driveFileId: string }[];
  ip: string;
};

export type CompleteResult =
  | {
      code: "OK";
      classId: number;
      late: boolean;
      submittedAt: number;
      files: SubmittedFile[];
      // Everyone the submission covers, the submitter first.
      members: string[];
    }
  | { code: Exclude<SubmitCode, "OK">; message?: string };

async function memberNames(db: Db, submissionId: number) {
  const rows = await db
    .select({ name: students.name })
    .from(submissionMembers)
    .innerJoin(students, eq(students.id, submissionMembers.studentId))
    .where(eq(submissionMembers.submissionId, submissionId))
    .orderBy(asc(submissionMembers.id))
    .all();
  return rows.map((r) => r.name);
}

// The Drive id the browser reported for each file, once Drive confirms the
// file is in the item's folder whole and under the name it was given.
async function checkUploads(
  drive: DriveIo,
  files: { id: number; originalName: string; driveName: string; size: number }[],
  uploads: { fileId: number; driveFileId: string }[],
  folderId: string | null,
): Promise<string[] | { code: "UPLOAD_FAILED"; message?: string }> {
  const given = new Map(uploads.map((u) => [u.fileId, u.driveFileId]));
  const driveIds = files.map((f) => given.get(f.id));
  if (
    files.length === 0 ||
    driveIds.some((id) => !id) ||
    new Set(driveIds).size !== files.length ||
    !folderId
  ) {
    return { code: "UPLOAD_FAILED", message: "Some files did not finish uploading." };
  }
  try {
    const found = await Promise.all(
      driveIds.map((id) => drive.getFile(id as string)),
    );
    for (const [i, file] of files.entries()) {
      const remote = found[i];
      if (
        !remote ||
        !remote.parents.includes(folderId) ||
        remote.name !== file.driveName ||
        remote.size !== file.size
      ) {
        return {
          code: "UPLOAD_FAILED",
          message: `"${file.originalName}" did not reach Google Drive.`,
        };
      }
    }
  } catch (error) {
    console.error("Could not check Drive upload", error);
    return { code: "UPLOAD_FAILED" };
  }
  return driveIds as string[];
}

export async function completeSubmission(
  db: Db,
  drive: DriveIo,
  input: CompleteInput,
  now: number = Date.now(),
): Promise<CompleteResult> {
  if (limited(input.ip, now)) return { code: "RATE_LIMITED" };

  const sub = await db
    .select({
      id: submissions.id,
      status: submissions.status,
      token: submissions.uploadToken,
      startedAt: submissions.startedAt,
      late: submissions.late,
      submittedAt: submissions.submittedAt,
      assignmentId: submissions.assignmentId,
      classId: assignments.classId,
      folderId: assignments.driveFolderId,
    })
    .from(submissions)
    .innerJoin(assignments, eq(assignments.id, submissions.assignmentId))
    .where(eq(submissions.id, input.submissionId))
    .get();
  if (!sub || sub.token !== input.token) return { code: "EXPIRED" };

  const files = await db
    .select()
    .from(submissionFiles)
    .where(eq(submissionFiles.submissionId, sub.id))
    .orderBy(asc(submissionFiles.id))
    .all();

  // A repeated request after success (e.g. a retry on a flaky connection).
  if (sub.status === "COMPLETE") {
    return {
      code: "OK",
      classId: sub.classId,
      late: sub.late,
      submittedAt: sub.submittedAt ?? now,
      files: await filesOf(db, sub.id),
      members: await memberNames(db, sub.id),
    };
  }
  if (now - sub.startedAt > UPLOAD_WINDOW_MS) return { code: "EXPIRED" };

  const driveIds = await checkUploads(drive, files, input.uploads, sub.folderId);
  if (!Array.isArray(driveIds)) return driveIds;

  const completed = await db.transaction(async (tx) => {
    // A group mate may have submitted for someone here since this upload
    // started. The transaction holds the write lock, so this check and the
    // update below can't interleave with another completion.
    const covering = await tx
      .select({ studentId: submissionMembers.studentId })
      .from(submissionMembers)
      .where(eq(submissionMembers.submissionId, sub.id))
      .all();
    const taken = await alreadyCovered(
      tx,
      sub.assignmentId,
      covering.map((m) => m.studentId),
    );
    if (taken.length) return { taken };
    const result = await tx
      .update(submissions)
      .set({ status: "COMPLETE", submittedAt: now })
      .where(
        and(
          eq(submissions.id, sub.id),
          eq(submissions.status, "PENDING"),
          eq(submissions.uploadToken, input.token),
        ),
      )
      .run();
    if (result.rowsAffected === 0) return false;
    for (const [i, file] of files.entries()) {
      await tx
        .update(submissionFiles)
        .set({ driveFileId: driveIds[i] })
        .where(eq(submissionFiles.id, file.id))
        .run();
    }
    return true;
  });
  if (typeof completed === "object") {
    return { code: "MEMBER_TAKEN", message: takenMessage(completed.taken) };
  }
  if (!completed) {
    // Another request finished it first, or a newer start took it over.
    const latest = await db
      .select({ status: submissions.status, token: submissions.uploadToken })
      .from(submissions)
      .where(eq(submissions.id, sub.id))
      .get();
    if (latest?.status !== "COMPLETE" || latest.token !== input.token) {
      return { code: "EXPIRED" };
    }
  }

  return {
    code: "OK",
    classId: sub.classId,
    late: sub.late,
    submittedAt: now,
    files: await filesOf(db, sub.id),
    members: await memberNames(db, sub.id),
  };
}

export type AddInput = Omit<StartInput, "memberIdsRaw">;

const NOT_ALLOWED = {
  code: "NOT_ALLOWED",
  message: "Adding files to this item is not open to you. Ask your lecturer.",
} as const;

// Adding files the student left out, once the lecturer has allowed it on
// their submission. Anyone the submission covers may add, until
// `addFilesUntil`, even after the item has closed: the lecturer chose to let
// them. The files already handed in, the time and the late mark stay as
// they are. Up to MAX_FILES per addition, like a first hand-in.
export async function startAddition(
  db: Db,
  drive: DriveIo,
  input: AddInput,
  now: number = Date.now(),
): Promise<StartResult> {
  if (limited(input.ip, now)) return { code: "RATE_LIMITED" };

  const student = await findEnrolledStudent(db, input.classId, input.studentIdRaw);
  if (typeof student === "string") return { code: student };

  const assignment = await db
    .select({ id: assignments.id })
    .from(assignments)
    .where(
      and(
        eq(assignments.id, input.assignmentId),
        eq(assignments.classId, input.classId),
      ),
    )
    .get();
  if (!assignment) return { code: "NO_ASSIGNMENT" };

  // Through the members table, so a group mate can add to the group's work.
  const sub = await db
    .select({ id: submissions.id, addFilesUntil: submissions.addFilesUntil })
    .from(submissionMembers)
    .innerJoin(submissions, eq(submissions.id, submissionMembers.submissionId))
    .where(
      and(
        eq(submissionMembers.assignmentId, assignment.id),
        eq(submissionMembers.studentId, student.id),
        eq(submissions.status, "COMPLETE"),
      ),
    )
    .get();
  if (!sub || !(now < (sub.addFilesUntil ?? 0))) return NOT_ALLOWED;

  const problem = checkFiles(input.files);
  if (problem) return { code: "BAD_FILE", message: problem };

  const planned = planFiles(student, input.files);
  const uploadUrls = await openUploads(db, drive, assignment.id, planned, input.origin);
  if (!uploadUrls) return { code: "UPLOAD_FAILED" };

  const token = randomUUID();
  const saved = await db.transaction(async (tx) => {
    // The lecturer may have stopped it or removed the submission while
    // Drive was being set up.
    const taken = await tx
      .update(submissions)
      .set({ addToken: token, addStartedAt: now })
      .where(
        and(
          eq(submissions.id, sub.id),
          eq(submissions.status, "COMPLETE"),
          sql`${submissions.addFilesUntil} > ${now}`,
        ),
      )
      .returning({ late: submissions.late })
      .get();
    if (!taken) return null;
    // An earlier addition that never finished is dropped.
    await tx
      .delete(submissionFiles)
      .where(
        and(
          eq(submissionFiles.submissionId, sub.id),
          isNull(submissionFiles.driveFileId),
        ),
      )
      .run();
    const fileRows = await tx
      .insert(submissionFiles)
      .values(planned.map((file) => ({ submissionId: sub.id, ...file })))
      .returning({ id: submissionFiles.id })
      .all();
    return { late: taken.late, fileIds: fileRows.map((f) => f.id) };
  });
  if (!saved) return NOT_ALLOWED;

  return {
    code: "OK",
    submissionId: sub.id,
    token,
    late: saved.late,
    uploads: saved.fileIds.map((fileId, i) => ({
      fileId,
      uploadUrl: uploadUrls[i],
    })),
  };
}

export async function completeAddition(
  db: Db,
  drive: DriveIo,
  input: CompleteInput,
  now: number = Date.now(),
): Promise<CompleteResult> {
  if (limited(input.ip, now)) return { code: "RATE_LIMITED" };

  const sub = await db
    .select({
      id: submissions.id,
      token: submissions.addToken,
      startedAt: submissions.addStartedAt,
      late: submissions.late,
      submittedAt: submissions.submittedAt,
      classId: assignments.classId,
      folderId: assignments.driveFolderId,
    })
    .from(submissions)
    .innerJoin(assignments, eq(assignments.id, submissions.assignmentId))
    .where(
      and(eq(submissions.id, input.submissionId), eq(submissions.status, "COMPLETE")),
    )
    .get();
  if (!sub) return { code: "EXPIRED" };

  const done = async (): Promise<CompleteResult> => ({
    code: "OK",
    classId: sub.classId,
    late: sub.late,
    submittedAt: sub.submittedAt ?? 0,
    files: await filesOf(db, sub.id),
    members: await memberNames(db, sub.id),
  });
  // The token is cleared on success, so a repeat (a retry on a flaky
  // connection) is known by its files already holding these Drive ids.
  const repeat = async () => {
    if (input.uploads.length === 0) return false;
    const rows = await db
      .select({ id: submissionFiles.id, driveFileId: submissionFiles.driveFileId })
      .from(submissionFiles)
      .where(
        and(
          eq(submissionFiles.submissionId, sub.id),
          inArray(
            submissionFiles.id,
            input.uploads.map((u) => u.fileId),
          ),
        ),
      )
      .all();
    return (
      rows.length === input.uploads.length &&
      input.uploads.every((u) =>
        rows.some((r) => r.id === u.fileId && r.driveFileId === u.driveFileId),
      )
    );
  };

  if (sub.token !== input.token) {
    return (await repeat()) ? await done() : { code: "EXPIRED" };
  }
  if (now - (sub.startedAt ?? 0) > UPLOAD_WINDOW_MS) return { code: "EXPIRED" };

  const files = await db
    .select()
    .from(submissionFiles)
    .where(
      and(
        eq(submissionFiles.submissionId, sub.id),
        isNull(submissionFiles.driveFileId),
      ),
    )
    .orderBy(asc(submissionFiles.id))
    .all();
  const driveIds = await checkUploads(drive, files, input.uploads, sub.folderId);
  if (!Array.isArray(driveIds)) return driveIds;

  const completed = await db.transaction(async (tx) => {
    // Only the addition holding the token finishes; a newer one may have
    // taken over, or the lecturer removed the submission.
    const result = await tx
      .update(submissions)
      .set({ addToken: null, addStartedAt: null })
      .where(
        and(eq(submissions.id, sub.id), eq(submissions.addToken, input.token)),
      )
      .run();
    if (result.rowsAffected === 0) return false;
    for (const [i, file] of files.entries()) {
      await tx
        .update(submissionFiles)
        .set({ driveFileId: driveIds[i], addedAt: now })
        .where(eq(submissionFiles.id, file.id))
        .run();
    }
    return true;
  });
  if (!completed && !(await repeat())) return { code: "EXPIRED" };
  return await done();
}

// The lecturer lets everyone a submission covers add files to it until
// `until`, or stops that with null. Only finished submissions.
export async function setAddFilesUntil(
  db: Db,
  submissionId: number,
  until: number | null,
): Promise<{ classId: number; assignmentId: number } | null> {
  const row = await db
    .update(submissions)
    .set({ addFilesUntil: until })
    .where(
      and(eq(submissions.id, submissionId), eq(submissions.status, "COMPLETE")),
    )
    .returning({ assignmentId: submissions.assignmentId })
    .get();
  if (!row) return null;
  const item = await db
    .select({ classId: assignments.classId })
    .from(assignments)
    .where(eq(assignments.id, row.assignmentId))
    .get();
  return item ? { classId: item.classId, assignmentId: row.assignmentId } : null;
}

// Takes back a submission, for when a student handed in the wrong thing:
// everyone it covered can submit again. Returns the Drive files to clear
// up, or null when it was already gone. In one transaction, which holds the
// write lock, so a student finishing the same upload can't interleave; their
// confirmation then finds nothing and expires.
export async function removeSubmission(
  db: Db,
  submissionId: number,
): Promise<{ classId: number; assignmentId: number; driveFileIds: string[] } | null> {
  return await db.transaction(async (tx) => {
    const sub = await tx
      .select({
        assignmentId: submissions.assignmentId,
        classId: assignments.classId,
      })
      .from(submissions)
      .innerJoin(assignments, eq(assignments.id, submissions.assignmentId))
      .where(eq(submissions.id, submissionId))
      .get();
    if (!sub) return null;
    const files = await tx
      .select({ driveFileId: submissionFiles.driveFileId })
      .from(submissionFiles)
      .where(eq(submissionFiles.submissionId, submissionId))
      .all();
    await tx
      .delete(submissionFiles)
      .where(eq(submissionFiles.submissionId, submissionId))
      .run();
    await tx
      .delete(submissionMembers)
      .where(eq(submissionMembers.submissionId, submissionId))
      .run();
    await tx.delete(submissions).where(eq(submissions.id, submissionId)).run();
    return {
      ...sub,
      driveFileIds: files.flatMap((f) => (f.driveFileId ? [f.driveFileId] : [])),
    };
  });
}

// Lateness follows the deadline: moving it re-judges every submission
// against when its upload started. Reads the stored deadline in the same
// statement, so overlapping deadline changes can't leave it judged against
// one that was since replaced.
export async function rejudgeLateness(
  db: Pick<Db, "update">,
  assignmentId: number,
): Promise<void> {
  await db
    .update(submissions)
    .set({
      late: sql`${submissions.startedAt} > (SELECT ${assignments.dueAt} FROM ${assignments} WHERE ${assignments.id} = ${submissions.assignmentId})`,
    })
    .where(eq(submissions.assignmentId, assignmentId))
    .run();
}
