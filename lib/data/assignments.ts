import { and, asc, count, eq, inArray, or, sql } from "drizzle-orm";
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

// A student counts as having handed in when a COMPLETE submission covers
// them: their own, or a group mate's that lists them.
function covered(db: Db) {
  return db
    .select({
      submissionId: submissions.id,
      assignmentId: submissionMembers.assignmentId,
      studentId: submissionMembers.studentId,
      submittedBy: submissions.studentId,
      late: submissions.late,
      submittedAt: submissions.submittedAt,
      addFilesUntil: submissions.addFilesUntil,
    })
    .from(submissionMembers)
    .innerJoin(submissions, eq(submissions.id, submissionMembers.submissionId));
}

// Every item set for a class, with how many have been handed in.
export async function getClassAssignments(db: Db, classId: number) {
  const rows = await db
    .select()
    .from(assignments)
    .where(eq(assignments.classId, classId))
    .orderBy(asc(assignments.dueAt), asc(assignments.id))
    .all();
  // Students handed in for, not submissions: a group of four counts four.
  const counts = rows.length
    ? await db
        .select({
          assignmentId: submissionMembers.assignmentId,
          submitted: count(),
          late: sql<number>`sum(${submissions.late})`,
        })
        .from(submissionMembers)
        .innerJoin(
          submissions,
          eq(submissions.id, submissionMembers.submissionId),
        )
        .where(
          and(
            eq(submissions.status, "COMPLETE"),
            inArray(
              submissionMembers.assignmentId,
              rows.map((r) => r.id),
            ),
          ),
        )
        .groupBy(submissionMembers.assignmentId)
        .all()
    : [];
  return rows.map((row) => {
    const c = counts.find((x) => x.assignmentId === row.id);
    return { ...row, submitted: c?.submitted ?? 0, late: Number(c?.late ?? 0) };
  });
}

export type RosterEntry = {
  id: number;
  studentId: string;
  name: string;
  active: boolean;
  submission: {
    id: number;
    late: boolean;
    submittedAt: number;
    // `addedAt` is set on files added after the hand-in.
    files: {
      name: string;
      driveFileId: string;
      size: number;
      addedAt: number | null;
    }[];
    // Until when the lecturer lets them add files they left out, or null.
    addFilesUntil: number | null;
    // Group work: who submitted, when it wasn't this student, and the
    // others the same submission covers.
    submittedBy: string | null;
    groupmates: string[];
  } | null;
};

// One assignment and every student's status for it.
export async function getAssignmentDetail(db: Db, assignmentId: number) {
  const row = await db
    .select({
      assignment: assignments,
      classCode: classes.code,
      moduleName: classes.moduleName,
      sheetError: classes.submissionsSheetError,
    })
    .from(assignments)
    .innerJoin(classes, eq(classes.id, assignments.classId))
    .where(eq(assignments.id, assignmentId))
    .get();
  if (!row) return null;

  const done = await covered(db)
    .where(
      and(
        eq(submissionMembers.assignmentId, assignmentId),
        eq(submissions.status, "COMPLETE"),
      ),
    )
    .all();
  const submissionIds = [...new Set(done.map((d) => d.submissionId))];
  const files = submissionIds.length
    ? await db
        .select({
          submissionId: submissionFiles.submissionId,
          name: submissionFiles.originalName,
          driveFileId: submissionFiles.driveFileId,
          size: submissionFiles.size,
          addedAt: submissionFiles.addedAt,
        })
        .from(submissionFiles)
        .where(
          inArray(submissionFiles.submissionId, submissionIds),
        )
        .orderBy(asc(submissionFiles.id))
        .all()
    : [];

  const roster = await db
    .select({
      id: students.id,
      studentId: students.studentId,
      name: students.name,
      active: enrollments.active,
    })
    .from(enrollments)
    .innerJoin(students, eq(students.id, enrollments.studentId))
    .where(
      and(
        eq(enrollments.classId, row.assignment.classId),
        done.length
          ? or(
              eq(enrollments.active, true),
              inArray(
                students.id,
                done.map((d) => d.studentId),
              ),
            )
          : eq(enrollments.active, true),
      ),
    )
    .orderBy(asc(students.name))
    .all();

  const names = new Map(roster.map((s) => [s.id, s.name]));
  const entries: RosterEntry[] = roster.map((s) => {
    const sub = done.find((d) => d.studentId === s.id);
    return {
      ...s,
      submission: sub
        ? {
            id: sub.submissionId,
            late: sub.late,
            submittedAt: sub.submittedAt ?? 0,
            addFilesUntil: sub.addFilesUntil,
            submittedBy:
              sub.submittedBy === s.id
                ? null
                : (names.get(sub.submittedBy) ?? null),
            groupmates: done
              .filter(
                (d) => d.submissionId === sub.submissionId && d.studentId !== s.id,
              )
              .map((d) => names.get(d.studentId) ?? "")
              .filter(Boolean),
            files: files
              .filter((f) => f.submissionId === sub.submissionId && f.driveFileId)
              .map((f) => ({
                name: f.name,
                driveFileId: f.driveFileId as string,
                size: f.size,
                addedAt: f.addedAt,
              })),
          }
        : null,
    };
  });

  return { ...row, roster: entries };
}

// Submissions of any status, so an item that has been started on is kept.
export async function hasSubmissions(
  db: Pick<Db, "select">,
  assignmentId: number,
) {
  const row = await db
    .select({ value: count() })
    .from(submissions)
    .where(eq(submissions.assignmentId, assignmentId))
    .get();
  return (row?.value ?? 0) > 0;
}

export type MatrixCell = { late: boolean; submittedAt: number } | null;

// Every student against every item in a class: who handed in what, so the
// missing work can be listed per item and per student.
export async function getClassSubmissionMatrix(db: Db, classId: number) {
  const items = await db
    .select({
      id: assignments.id,
      title: assignments.title,
      kind: assignments.kind,
      dueAt: assignments.dueAt,
      open: assignments.open,
      closesAt: assignments.closesAt,
    })
    .from(assignments)
    .where(eq(assignments.classId, classId))
    .orderBy(asc(assignments.dueAt), asc(assignments.id))
    .all();

  const done = items.length
    ? await covered(db)
        .where(
          and(
            eq(submissions.status, "COMPLETE"),
            inArray(
              submissionMembers.assignmentId,
              items.map((i) => i.id),
            ),
          ),
        )
        .all()
    : [];

  // Students who have left the sheet are no longer chased for work.
  const roster = await db
    .select({
      id: students.id,
      studentId: students.studentId,
      name: students.name,
    })
    .from(enrollments)
    .innerJoin(students, eq(students.id, enrollments.studentId))
    .where(and(eq(enrollments.classId, classId), eq(enrollments.active, true)))
    .orderBy(asc(students.name))
    .all();

  const cells = new Map<string, MatrixCell>();
  for (const d of done) {
    cells.set(`${d.studentId}:${d.assignmentId}`, {
      late: d.late,
      submittedAt: d.submittedAt ?? 0,
    });
  }
  const cell = (studentRowId: number, assignmentId: number): MatrixCell =>
    cells.get(`${studentRowId}:${assignmentId}`) ?? null;

  return {
    items: items.map((item) => ({
      ...item,
      missing: roster.filter((s) => !cell(s.id, item.id)),
    })),
    students: roster.map((s) => ({
      ...s,
      cells: Object.fromEntries(items.map((i) => [i.id, cell(s.id, i.id)])) as Record<
        number,
        MatrixCell
      >,
      missing: items.filter((i) => !cell(s.id, i.id)).length,
    })),
  };
}
