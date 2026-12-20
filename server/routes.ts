import { Router } from 'express';
import type { NextFunction, Request, Response } from 'express';
import {
  type AuthenticatedRequest,
  createToken,
  extractAuthUser,
  hashPassword,
  requireAdmin,
  requireAuth,
  requireTeacher,
  verifyPassword,
} from './auth.ts';
import {
  SCHEMA_TABLES,
  type SchemaTableName,
  db,
  getDbConnectionSummary,
  getDbDriver,
  nowSqlTimestamp,
  resetPostgresSequences,
  seedIfEmpty,
} from './db.ts';

export const apiRouter = Router();

let logMaxThreshold = 50;

function asyncRoute(
  fn: (req: AuthenticatedRequest, res: Response, next: NextFunction) => Promise<void>
) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req as AuthenticatedRequest, res, next)).catch(next);
  };
}

async function recordLog(params: {
  teacherId?: number | null;
  adminId?: number | null;
  reason: string;
  actionType: 'ADD' | 'EDIT' | 'DELETE' | 'LOGIN' | 'REGISTER' | 'CLEANUP';
  affectedTable: string;
  affectedRecordId: number;
  status: 'Pending' | 'Approved' | 'Rejected' | 'Logged';
}): Promise<number> {
  const result = await db.execute(
    `INSERT INTO "Log" (
      "TeacherID", "AdminID", "Reason", "ActionType", "AffectedTable", "AffectedRecordID", "Timestamp", "Status"
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      params.teacherId ?? null,
      params.adminId ?? null,
      params.reason.trim().slice(0, 255),
      params.actionType.slice(0, 10),
      params.affectedTable.slice(0, 20),
      params.affectedRecordId,
      nowSqlTimestamp(),
      params.status.slice(0, 10),
    ]
  );
  return result.insertId;
}

async function verifySectionAccess(
  sectionId: number,
  user: NonNullable<AuthenticatedRequest['authUser']>,
  res: Response
): Promise<{ SectionID: number; CourseID: number; SectionName: string } | null> {
  const sec = await db.queryOne<{ SectionID: number; CourseID: number; SectionName: string }>(
    'SELECT "SectionID", "CourseID", "SectionName" FROM "Section" WHERE "SectionID" = ?',
    [sectionId]
  );
  if (!sec) {
    res.status(404).json({ error: 'Section not found.' });
    return null;
  }
  if (user.role === 'teacher') {
    const link = await db.queryOne<{ SectionSubjectID: number }>(
      'SELECT "SectionSubjectID" FROM "SectionSubject" WHERE "SectionID" = ? AND "TeacherID" = ? LIMIT 1',
      [sectionId, user.id]
    );
    if (!link) {
      res.status(403).json({ error: 'Access denied: you do not handle this section.' });
      return null;
    }
  }
  return sec;
}

async function verifySectionSubjectAccess(
  sectionId: number,
  subjectId: number,
  teacherId: number,
  res: Response
): Promise<boolean> {
  const link = await db.queryOne<{ SectionSubjectID: number }>(
    'SELECT "SectionSubjectID" FROM "SectionSubject" WHERE "SectionID" = ? AND "SubjectID" = ? AND "TeacherID" = ? LIMIT 1',
    [sectionId, subjectId, teacherId]
  );
  if (!link) {
    res.status(403).json({
      error: 'Access denied: you are not assigned to teach this subject for this section.',
    });
    return false;
  }
  return true;
}

type Standing = 'Passed' | 'At Risk' | 'No Grades';

function round1(val: number): number {
  return Math.round(val * 10) / 10;
}

function getStanding(avgPct: number | null): Standing {
  if (avgPct === null) return 'No Grades';
  return avgPct >= 60 ? 'Passed' : 'At Risk';
}

function getEquivalentGrade(avgPct: number | null): string | null {
  if (avgPct === null) return null;
  if (avgPct >= 96) return '1.00';
  if (avgPct >= 92) return '1.25';
  if (avgPct >= 87) return '1.50';
  if (avgPct >= 82) return '1.75';
  if (avgPct >= 77) return '2.00';
  if (avgPct >= 72) return '2.25';
  if (avgPct >= 67) return '2.50';
  if (avgPct >= 63) return '2.75';
  if (avgPct >= 60) return '3.00';
  return '5.00';
}

interface RawScoreRow {
  StudentID: number;
  SubjectID: number;
  Score: number;
  MaxScore: number;
}

interface RawAttendanceRow {
  StudentID: number;
  SubjectID: number;
  Status: string;
}

interface ComputedStudentMetrics {
  scoreCount: number;
  subjectsGraded: number;
  totalEarned: number;
  totalMax: number;
  avgPercentage: number | null;
  equivalentGrade: string | null;
  standing: Standing;
  attendanceTotal: number;
  presentCount: number;
  lateCount: number;
  excusedCount: number;
  absentCount: number;
  attendanceRate: number | null;
}

function computeMetricsByStudent(
  scores: RawScoreRow[],
  attendance: RawAttendanceRow[]
): Map<number, ComputedStudentMetrics> {
  const map = new Map<
    number,
    {
      scoreCount: number;
      totalEarned: number;
      totalMax: number;
      bySubject: Map<number, { earned: number; max: number }>;
      attendanceTotal: number;
      presentCount: number;
      lateCount: number;
      excusedCount: number;
      absentCount: number;
    }
  >();

  const ensure = (studentId: number) => {
    let entry = map.get(studentId);
    if (!entry) {
      entry = {
        scoreCount: 0,
        totalEarned: 0,
        totalMax: 0,
        bySubject: new Map(),
        attendanceTotal: 0,
        presentCount: 0,
        lateCount: 0,
        excusedCount: 0,
        absentCount: 0,
      };
      map.set(studentId, entry);
    }
    return entry;
  };

  for (const sc of scores) {
    const maxScore = Number(sc.MaxScore || 0);
    const score = Number(sc.Score || 0);
    if (maxScore <= 0) continue;
    const entry = ensure(Number(sc.StudentID));
    entry.scoreCount += 1;
    entry.totalEarned += score;
    entry.totalMax += maxScore;
    const sub = entry.bySubject.get(Number(sc.SubjectID)) ?? { earned: 0, max: 0 };
    sub.earned += score;
    sub.max += maxScore;
    entry.bySubject.set(Number(sc.SubjectID), sub);
  }

  for (const att of attendance) {
    const entry = ensure(Number(att.StudentID));
    entry.attendanceTotal += 1;
    if (att.Status === 'Present') entry.presentCount += 1;
    else if (att.Status === 'Late') entry.lateCount += 1;
    else if (att.Status === 'Excused') entry.excusedCount += 1;
    else if (att.Status === 'Absent') entry.absentCount += 1;
  }

  const out = new Map<number, ComputedStudentMetrics>();
  for (const [studentId, e] of map.entries()) {
    const subjectPercentages: number[] = [];
    for (const sub of e.bySubject.values()) {
      if (sub.max > 0) {
        subjectPercentages.push((sub.earned / sub.max) * 100);
      }
    }
    const avgPercentage =
      subjectPercentages.length > 0
        ? round1(subjectPercentages.reduce((acc, v) => acc + v, 0) / subjectPercentages.length)
        : null;
    const attended = e.presentCount + e.lateCount + e.excusedCount;
    const attendanceRate =
      e.attendanceTotal > 0 ? round1((attended / e.attendanceTotal) * 100) : null;

    out.set(studentId, {
      scoreCount: e.scoreCount,
      subjectsGraded: subjectPercentages.length,
      totalEarned: round1(e.totalEarned),
      totalMax: round1(e.totalMax),
      avgPercentage,
      equivalentGrade: getEquivalentGrade(avgPercentage),
      standing: getStanding(avgPercentage),
      attendanceTotal: e.attendanceTotal,
      presentCount: e.presentCount,
      lateCount: e.lateCount,
      excusedCount: e.excusedCount,
      absentCount: e.absentCount,
      attendanceRate,
    });
  }
  return out;
}

const EMPTY_STUDENT_METRICS: ComputedStudentMetrics = {
  scoreCount: 0,
  subjectsGraded: 0,
  totalEarned: 0,
  totalMax: 0,
  avgPercentage: null,
  equivalentGrade: null,
  standing: 'No Grades',
  attendanceTotal: 0,
  presentCount: 0,
  lateCount: 0,
  excusedCount: 0,
  absentCount: 0,
  attendanceRate: null,
};

// Health check
apiRouter.get(
  '/health',
  asyncRoute(async (_req, res) => {
    await db.queryOne('SELECT 1 AS ok');
    res.json({ ok: true, database: getDbDriver(), target: getDbConnectionSummary() });
  })
);

// ==================== AUTH ====================

apiRouter.post(
  '/auth/register',
  asyncRoute(async (req, res) => {
    const { name, email, password } = req.body as {
      name?: string;
      email?: string;
      password?: string;
    };

    if (!name?.trim() || !email?.trim() || !password) {
      res.status(400).json({ error: 'Name, email, and password are required.' });
      return;
    }
    if (password.length < 6) {
      res.status(400).json({ error: 'Password must be at least 6 characters long.' });
      return;
    }

    const normalizedEmail = email.trim().toLowerCase();
    const existingTeacher = await db.queryOne(
      'SELECT "TeacherID" FROM "Teacher" WHERE lower("Email") = ?',
      [normalizedEmail]
    );
    const existingAdmin = await db.queryOne(
      'SELECT "AdminID" FROM "Admin" WHERE lower("Email") = ?',
      [normalizedEmail]
    );
    if (existingTeacher || existingAdmin) {
      res.status(409).json({ error: 'An account with this email already exists.' });
      return;
    }

    const pwHash = hashPassword(password);
    const info = await db.execute(
      'INSERT INTO "Teacher" ("Name", "Email", "Password") VALUES (?, ?, ?)',
      [name.trim(), normalizedEmail, pwHash]
    );

    const teacherId = info.insertId;
    const authUser = {
      id: teacherId,
      role: 'teacher' as const,
      name: name.trim(),
      email: normalizedEmail,
    };

    await recordLog({
      teacherId,
      reason: 'Teacher account registered',
      actionType: 'REGISTER',
      affectedTable: 'Teacher',
      affectedRecordId: teacherId,
      status: 'Logged',
    });

    res.status(201).json({ token: createToken(authUser), user: authUser });
  })
);

apiRouter.post(
  '/auth/login',
  asyncRoute(async (req, res) => {
    const { email, password, role } = req.body as {
      email?: string;
      password?: string;
      role?: 'teacher' | 'admin';
    };

    if (!email || !password) {
      res.status(400).json({ error: 'Email and password are required.' });
      return;
    }

    const identifier = email.trim().toLowerCase();

    if (!role || role === 'teacher') {
      const teacher = await db.queryOne<{
        TeacherID: number;
        Name: string;
        Email: string;
        Password: string;
      }>('SELECT * FROM "Teacher" WHERE lower("Email") = ?', [identifier]);

      if (teacher && verifyPassword(password, teacher.Password)) {
        const authUser = {
          id: teacher.TeacherID,
          role: 'teacher' as const,
          name: teacher.Name,
          email: teacher.Email,
        };
        await recordLog({
          teacherId: teacher.TeacherID,
          reason: 'Teacher signed in',
          actionType: 'LOGIN',
          affectedTable: 'Teacher',
          affectedRecordId: teacher.TeacherID,
          status: 'Logged',
        });
        res.json({ token: createToken(authUser), user: authUser });
        return;
      }
      if (role === 'teacher') {
        res.status(401).json({ error: 'Invalid teacher email or password.' });
        return;
      }
    }

    if (!role || role === 'admin') {
      const admin = await db.queryOne<{
        AdminID: number;
        Name: string;
        Email: string;
        Password: string;
      }>('SELECT * FROM "Admin" WHERE lower("Email") = ?', [identifier]);

      if (admin && verifyPassword(password, admin.Password)) {
        const authUser = {
          id: admin.AdminID,
          role: 'admin' as const,
          name: admin.Name,
          email: admin.Email,
        };
        await recordLog({
          adminId: admin.AdminID,
          reason: 'Administrator signed in',
          actionType: 'LOGIN',
          affectedTable: 'Admin',
          affectedRecordId: admin.AdminID,
          status: 'Logged',
        });
        res.json({ token: createToken(authUser), user: authUser });
        return;
      }
    }

    res.status(401).json({ error: 'Invalid credentials. Please check your email and password.' });
  })
);

apiRouter.get('/auth/me', requireAuth, (req: AuthenticatedRequest, res) => {
  res.json({ user: req.authUser });
});

// ==================== DASHBOARD ====================

apiRouter.get(
  '/dashboard',
  requireAuth,
  asyncRoute(async (req, res) => {
    const user = req.authUser!;
    const isTeacher = user.role === 'teacher';

    const sectionsCount = isTeacher
      ? (
          await db.queryOne<{ c: number }>(
            'SELECT COUNT(DISTINCT "SectionID") AS c FROM "SectionSubject" WHERE "TeacherID" = ?',
            [user.id]
          )
        )?.c ?? 0
      : (await db.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM "Section"'))?.c ?? 0;

    const studentsCount = isTeacher
      ? (
          await db.queryOne<{ c: number }>(
            `SELECT COUNT(DISTINCT st."StudentID") AS c
             FROM "Student" st
             JOIN "SectionSubject" ss ON ss."SectionID" = st."SectionID"
             WHERE ss."TeacherID" = ? AND st."Status" = 'Active'`,
            [user.id]
          )
        )?.c ?? 0
      : (
          await db.queryOne<{ c: number }>(
            `SELECT COUNT(*) AS c FROM "Student" WHERE "Status" = 'Active'`
          )
        )?.c ?? 0;

    const scoresCount = isTeacher
      ? (
          await db.queryOne<{ c: number }>(
            `SELECT COUNT(DISTINCT sc."ScoreID") AS c
             FROM "StudentScore" sc
             JOIN "Student" st ON st."StudentID" = sc."StudentID"
             JOIN "Assessment" a ON a."AssessmentID" = sc."AssessmentID"
             JOIN "SectionSubject" ss ON ss."SectionID" = st."SectionID" AND ss."SubjectID" = a."SubjectID"
             WHERE ss."TeacherID" = ? AND st."Status" = 'Active'`,
            [user.id]
          )
        )?.c ?? 0
      : (await db.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM "StudentScore"'))?.c ?? 0;

    const pendingReviews = isTeacher
      ? (
          await db.queryOne<{ c: number }>(
            `SELECT COUNT(*) AS c FROM "Log" WHERE "TeacherID" = ? AND "Status" = 'Pending'`,
            [user.id]
          )
        )?.c ?? 0
      : (
          await db.queryOne<{ c: number }>(
            `SELECT COUNT(*) AS c FROM "Log" WHERE "Status" = 'Pending'`
          )
        )?.c ?? 0;

    const coursesCount = (await db.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM "Course"'))?.c ?? 0;
    const subjectsCount = (await db.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM "Subject"'))?.c ?? 0;
    const teachersCount = (await db.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM "Teacher"'))?.c ?? 0;
    const totalLogs = (await db.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM "Log"'))?.c ?? 0;

    const recentLogs = isTeacher
      ? await db.query(
          `SELECT l.*, t."Name" AS "TeacherName", a."Name" AS "AdminName"
           FROM "Log" l
           LEFT JOIN "Teacher" t ON t."TeacherID" = l."TeacherID"
           LEFT JOIN "Admin" a ON a."AdminID" = l."AdminID"
           WHERE l."TeacherID" = ? AND l."ActionType" IN ('ADD', 'EDIT', 'DELETE')
           ORDER BY l."Timestamp" DESC, l."LogID" DESC
           LIMIT 6`,
          [user.id]
        )
      : await db.query(
          `SELECT l.*, t."Name" AS "TeacherName", a."Name" AS "AdminName"
           FROM "Log" l
           LEFT JOIN "Teacher" t ON t."TeacherID" = l."TeacherID"
           LEFT JOIN "Admin" a ON a."AdminID" = l."AdminID"
           WHERE l."ActionType" IN ('ADD', 'EDIT', 'DELETE')
           ORDER BY CASE WHEN l."Status" = 'Pending' THEN 0 ELSE 1 END, l."Timestamp" DESC, l."LogID" DESC
           LIMIT 8`
        );

    // Fetch non-inflated active sections, students, scores, and attendance separately
    const sectionRows = await db.query<{
      SectionID: number;
      SectionName: string;
      CourseName: string;
    }>(
      `SELECT s."SectionID", s."SectionName", c."CourseName"
       FROM "Section" s
       JOIN "Course" c ON c."CourseID" = s."CourseID"
       ${
         isTeacher
           ? 'WHERE EXISTS (SELECT 1 FROM "SectionSubject" ss WHERE ss."SectionID" = s."SectionID" AND ss."TeacherID" = ?)'
           : ''
       }
       ORDER BY s."SectionName" ASC`,
      isTeacher ? [user.id] : []
    );

    const activeStudents = await db.query<{ StudentID: number; SectionID: number }>(
      isTeacher
        ? `SELECT DISTINCT st."StudentID", st."SectionID"
           FROM "Student" st
           JOIN "SectionSubject" ss ON ss."SectionID" = st."SectionID"
           WHERE ss."TeacherID" = ? AND st."Status" = 'Active'`
        : `SELECT "StudentID", "SectionID" FROM "Student" WHERE "Status" = 'Active'`,
      isTeacher ? [user.id] : []
    );

    const scoreRows = await db.query<RawScoreRow>(
      isTeacher
        ? `SELECT sc."StudentID", a."SubjectID", sc."Score", a."MaxScore"
           FROM "StudentScore" sc
           JOIN "Student" st ON st."StudentID" = sc."StudentID"
           JOIN "Assessment" a ON a."AssessmentID" = sc."AssessmentID"
           JOIN "SectionSubject" ss ON ss."SectionID" = st."SectionID" AND ss."SubjectID" = a."SubjectID"
           WHERE ss."TeacherID" = ? AND st."Status" = 'Active'`
        : `SELECT sc."StudentID", a."SubjectID", sc."Score", a."MaxScore"
           FROM "StudentScore" sc
           JOIN "Student" st ON st."StudentID" = sc."StudentID"
           JOIN "Assessment" a ON a."AssessmentID" = sc."AssessmentID"
           WHERE st."Status" = 'Active'`,
      isTeacher ? [user.id] : []
    );

    const attendanceRows = await db.query<RawAttendanceRow>(
      isTeacher
        ? `SELECT att."StudentID", att."SubjectID", att."Status"
           FROM "Attendance" att
           JOIN "Student" st ON st."StudentID" = att."StudentID"
           JOIN "SectionSubject" ss ON ss."SectionID" = st."SectionID" AND ss."SubjectID" = att."SubjectID"
           WHERE ss."TeacherID" = ? AND st."Status" = 'Active'`
        : `SELECT att."StudentID", att."SubjectID", att."Status"
           FROM "Attendance" att
           JOIN "Student" st ON st."StudentID" = att."StudentID"
           WHERE st."Status" = 'Active'`,
      isTeacher ? [user.id] : []
    );

    const metricsByStudent = computeMetricsByStudent(scoreRows, attendanceRows);

    const gradedStudentAvgs: number[] = [];
    let atRiskStudents = 0;
    let totalAttRecords = 0;
    let totalAttAttended = 0;
    for (const st of activeStudents) {
      const m = metricsByStudent.get(st.StudentID);
      if (!m) continue;
      if (m.avgPercentage !== null) {
        gradedStudentAvgs.push(m.avgPercentage);
        if (m.standing === 'At Risk') atRiskStudents += 1;
      }
      totalAttRecords += m.attendanceTotal;
      totalAttAttended += m.presentCount + m.lateCount + m.excusedCount;
    }

    const overallAvgGrade =
      gradedStudentAvgs.length > 0
        ? round1(gradedStudentAvgs.reduce((acc, v) => acc + v, 0) / gradedStudentAvgs.length)
        : null;
    const overallAttendanceRate =
      totalAttRecords > 0 ? round1((totalAttAttended / totalAttRecords) * 100) : null;

    const sectionSummaries = sectionRows.map((sec) => {
      const secStudents = activeStudents.filter((st) => st.SectionID === sec.SectionID);
      const avgs: number[] = [];
      let absences = 0;
      let secAttTotal = 0;
      let secAttAttended = 0;
      for (const st of secStudents) {
        const m = metricsByStudent.get(st.StudentID);
        if (!m) continue;
        if (m.avgPercentage !== null) avgs.push(m.avgPercentage);
        absences += m.absentCount;
        secAttTotal += m.attendanceTotal;
        secAttAttended += m.presentCount + m.lateCount + m.excusedCount;
      }
      return {
        SectionID: sec.SectionID,
        SectionName: sec.SectionName,
        CourseName: sec.CourseName,
        student_count: secStudents.length,
        avg_grade_pct:
          avgs.length > 0 ? round1(avgs.reduce((acc, v) => acc + v, 0) / avgs.length) : null,
        attendance_rate: secAttTotal > 0 ? round1((secAttAttended / secAttTotal) * 100) : null,
        absences_count: absences,
      };
    });

    res.json({
      role: user.role,
      metrics: {
        sections: sectionsCount,
        students: studentsCount,
        scores: scoresCount,
        pendingReviews,
        courses: coursesCount,
        subjects: subjectsCount,
        teachers: teachersCount,
        totalLogs,
        logThreshold: logMaxThreshold,
        avgGradePct: overallAvgGrade,
        attendanceRate: overallAttendanceRate,
        atRiskStudents,
      },
      recentLogs,
      sectionSummaries,
    });
  })
);

// ==================== CATALOG (COURSES, SUBJECTS, TEACHERS) ====================

apiRouter.get(
  '/courses',
  requireAuth,
  asyncRoute(async (_req, res) => {
    res.json(await db.query('SELECT * FROM "Course" ORDER BY "CourseName" ASC'));
  })
);

apiRouter.post(
  '/courses',
  requireAdmin,
  asyncRoute(async (req, res) => {
    const { courseName } = req.body as { courseName?: string };
    if (!courseName?.trim()) {
      res.status(400).json({ error: 'Course name is required.' });
      return;
    }
    try {
      const info = await db.execute('INSERT INTO "Course" ("CourseName") VALUES (?)', [
        courseName.trim(),
      ]);
      await recordLog({
        adminId: req.authUser!.id,
        reason: `Added course ${courseName.trim()}`,
        actionType: 'ADD',
        affectedTable: 'Course',
        affectedRecordId: info.insertId,
        status: 'Approved',
      });
      res
        .status(201)
        .json(await db.queryOne('SELECT * FROM "Course" WHERE "CourseID" = ?', [info.insertId]));
    } catch {
      res.status(409).json({ error: 'Course already exists.' });
    }
  })
);

apiRouter.get(
  '/subjects',
  requireAuth,
  asyncRoute(async (_req, res) => {
    res.json(await db.query('SELECT * FROM "Subject" ORDER BY "SubjectName" ASC'));
  })
);

apiRouter.post(
  '/subjects',
  requireAdmin,
  asyncRoute(async (req, res) => {
    const { subjectName } = req.body as { subjectName?: string };
    if (!subjectName?.trim()) {
      res.status(400).json({ error: 'Subject name is required.' });
      return;
    }
    const info = await db.execute('INSERT INTO "Subject" ("SubjectName") VALUES (?)', [
      subjectName.trim(),
    ]);
    await recordLog({
      adminId: req.authUser!.id,
      reason: `Added subject ${subjectName.trim()}`,
      actionType: 'ADD',
      affectedTable: 'Subject',
      affectedRecordId: info.insertId,
      status: 'Approved',
    });
    res
      .status(201)
      .json(await db.queryOne('SELECT * FROM "Subject" WHERE "SubjectID" = ?', [info.insertId]));
  })
);

apiRouter.get(
  '/course-subjects',
  requireAuth,
  asyncRoute(async (_req, res) => {
    const rows = await db.query(
      `SELECT cs."CourseID", cs."SubjectID", c."CourseName", s."SubjectName"
       FROM "CourseSubject" cs
       JOIN "Course" c ON c."CourseID" = cs."CourseID"
       JOIN "Subject" s ON s."SubjectID" = cs."SubjectID"
       ORDER BY c."CourseName" ASC, s."SubjectName" ASC`
    );
    res.json(rows);
  })
);

apiRouter.post(
  '/course-subjects',
  requireAdmin,
  asyncRoute(async (req, res) => {
    const { courseId, subjectId } = req.body as { courseId?: number; subjectId?: number };
    if (!courseId || !subjectId) {
      res.status(400).json({ error: 'Course and subject are required.' });
      return;
    }
    try {
      await db.execute('INSERT INTO "CourseSubject" ("CourseID", "SubjectID") VALUES (?, ?)', [
        Number(courseId),
        Number(subjectId),
      ]);

      // If this subject is already managed by a teacher, automatically attach it to sections of this course
      const assigned = await db.queryOne<{ TeacherID: number }>(
        'SELECT "TeacherID" FROM "SectionSubject" WHERE "SubjectID" = ? LIMIT 1',
        [Number(subjectId)]
      );
      if (assigned) {
        const courseSections = await db.query<{ SectionID: number }>(
          'SELECT "SectionID" FROM "Section" WHERE "CourseID" = ?',
          [Number(courseId)]
        );
        for (const sec of courseSections) {
          const exists = await db.queryOne(
            'SELECT "SectionSubjectID" FROM "SectionSubject" WHERE "SectionID" = ? AND "SubjectID" = ? LIMIT 1',
            [sec.SectionID, Number(subjectId)]
          );
          if (!exists) {
            await db.execute(
              'INSERT INTO "SectionSubject" ("SectionID", "SubjectID", "TeacherID") VALUES (?, ?, ?)',
              [sec.SectionID, Number(subjectId), assigned.TeacherID]
            );
          }
        }
      }

      await recordLog({
        adminId: req.authUser!.id,
        reason: `Mapped Subject #${subjectId} to Course #${courseId}`,
        actionType: 'ADD',
        affectedTable: 'CourseSubject',
        affectedRecordId: Number(courseId),
        status: 'Approved',
      });
      res.status(201).json({ ok: true });
    } catch {
      res.status(409).json({ error: 'This subject is already mapped to the selected course.' });
    }
  })
);

apiRouter.delete(
  '/course-subjects',
  requireAdmin,
  asyncRoute(async (req, res) => {
    const courseId = Number(req.body?.courseId ?? req.query.courseId);
    const subjectId = Number(req.body?.subjectId ?? req.query.subjectId);
    if (!courseId || !subjectId) {
      res.status(400).json({ error: 'Course and subject are required.' });
      return;
    }
    await db.execute('DELETE FROM "CourseSubject" WHERE "CourseID" = ? AND "SubjectID" = ?', [
      courseId,
      subjectId,
    ]);
    await db.execute(
      `DELETE FROM "SectionSubject"
       WHERE "SubjectID" = ? AND "SectionID" IN (SELECT "SectionID" FROM "Section" WHERE "CourseID" = ?)`,
      [subjectId, courseId]
    );
    await recordLog({
      adminId: req.authUser!.id,
      reason: `Removed Subject #${subjectId} from Course #${courseId}`,
      actionType: 'DELETE',
      affectedTable: 'CourseSubject',
      affectedRecordId: courseId,
      status: 'Approved',
    });
    res.json({ ok: true });
  })
);

// ==================== TEACHER <-> SUBJECT <-> COURSE MANAGEMENT ====================

apiRouter.get(
  '/teacher-subjects',
  requireAuth,
  asyncRoute(async (req, res) => {
    const user = req.authUser!;
    const { search } = req.query as { search?: string };

    const teacherConditions: string[] = ['1=1'];
    const teacherArgs: Array<string | number> = [];

    if (user.role === 'teacher') {
      teacherConditions.push('t."TeacherID" = ?');
      teacherArgs.push(user.id);
    }

    const teachers = await db.query<{ TeacherID: number; Name: string; Email: string }>(
      `SELECT t."TeacherID", t."Name", t."Email"
       FROM "Teacher" t
       WHERE ${teacherConditions.join(' AND ')}
       ORDER BY t."Name" ASC`,
      teacherArgs
    );

    const assignments = await db.query<{
      TeacherID: number;
      SubjectID: number;
      SubjectName: string;
      SectionID: number;
      SectionName: string;
      CourseID: number;
      CourseName: string;
      student_count: number;
    }>(
      `SELECT
        ss."TeacherID",
        ss."SubjectID",
        sub."SubjectName",
        s."SectionID",
        s."SectionName",
        c."CourseID",
        c."CourseName",
        COUNT(DISTINCT CASE WHEN st."Status" = 'Active' THEN st."StudentID" END) AS student_count
       FROM "SectionSubject" ss
       JOIN "Subject" sub ON sub."SubjectID" = ss."SubjectID"
       JOIN "Section" s ON s."SectionID" = ss."SectionID"
       JOIN "Course" c ON c."CourseID" = s."CourseID"
       LEFT JOIN "Student" st ON st."SectionID" = s."SectionID"
       GROUP BY ss."TeacherID", ss."SubjectID", sub."SubjectName", s."SectionID", s."SectionName", c."CourseID", c."CourseName"
       ORDER BY sub."SubjectName" ASC, c."CourseName" ASC, s."SectionName" ASC`
    );

    const subjectCourses = await db.query<{
      SubjectID: number;
      CourseID: number;
      CourseName: string;
    }>(
      `SELECT cs."SubjectID", c."CourseID", c."CourseName"
       FROM "CourseSubject" cs
       JOIN "Course" c ON c."CourseID" = cs."CourseID"
       ORDER BY c."CourseName" ASC`
    );

    const coursesBySubject = new Map<number, Array<{ CourseID: number; CourseName: string }>>();
    for (const sc of subjectCourses) {
      const list = coursesBySubject.get(sc.SubjectID) ?? [];
      list.push({ CourseID: sc.CourseID, CourseName: sc.CourseName });
      coursesBySubject.set(sc.SubjectID, list);
    }

    const q = search?.trim().toLowerCase() || '';

    const rows = teachers
      .map((t) => {
        const myLinks = assignments.filter((a) => a.TeacherID === t.TeacherID);
        const bySubject = new Map<
          number,
          {
            SubjectID: number;
            SubjectName: string;
            courses: Array<{ CourseID: number; CourseName: string }>;
            sections: Array<{
              SectionID: number;
              SectionName: string;
              CourseName: string;
              student_count: number;
            }>;
            studentCount: number;
          }
        >();

        const distinctCourseIds = new Set<number>();
        const distinctSectionMap = new Map<number, number>();

        for (const a of myLinks) {
          let entry = bySubject.get(a.SubjectID);
          if (!entry) {
            const linkedCourses = coursesBySubject.get(a.SubjectID) ?? [];
            for (const lc of linkedCourses) distinctCourseIds.add(lc.CourseID);
            entry = {
              SubjectID: a.SubjectID,
              SubjectName: a.SubjectName,
              courses: linkedCourses,
              sections: [],
              studentCount: 0,
            };
            bySubject.set(a.SubjectID, entry);
          }
          if (!entry.sections.some((sec) => sec.SectionID === a.SectionID)) {
            const scCount = Number(a.student_count || 0);
            entry.sections.push({
              SectionID: a.SectionID,
              SectionName: a.SectionName,
              CourseName: a.CourseName,
              student_count: scCount,
            });
            entry.studentCount += scCount;
          }
          distinctCourseIds.add(a.CourseID);
          distinctSectionMap.set(a.SectionID, Number(a.student_count || 0));
        }

        const totalStudents = Array.from(distinctSectionMap.values()).reduce(
          (sum, val) => sum + val,
          0
        );

        return {
          TeacherID: t.TeacherID,
          Name: t.Name,
          Email: t.Email,
          subjects: Array.from(bySubject.values()).sort((a, b) =>
            a.SubjectName.localeCompare(b.SubjectName)
          ),
          courseCount: distinctCourseIds.size,
          sectionCount: distinctSectionMap.size,
          studentCount: totalStudents,
        };
      })
      .filter((row) => {
        if (!q) return true;
        if (row.Name.toLowerCase().includes(q) || row.Email.toLowerCase().includes(q)) return true;
        return row.subjects.some(
          (s) =>
            s.SubjectName.toLowerCase().includes(q) ||
            s.courses.some((c) => c.CourseName.toLowerCase().includes(q))
        );
      });

    res.json(rows);
  })
);

apiRouter.post(
  '/teacher-subjects',
  requireAdmin,
  asyncRoute(async (req, res) => {
    const admin = req.authUser!;
    const { teacherId, subjectId } = req.body as { teacherId?: number; subjectId?: number };
    const tId = Number(teacherId);
    const sId = Number(subjectId);
    if (!tId || !sId) {
      res.status(400).json({ error: 'Teacher and subject are required.' });
      return;
    }

    const teacher = await db.queryOne<{ TeacherID: number; Name: string }>(
      'SELECT "TeacherID", "Name" FROM "Teacher" WHERE "TeacherID" = ?',
      [tId]
    );
    if (!teacher) {
      res.status(404).json({ error: 'Teacher not found.' });
      return;
    }

    const subject = await db.queryOne<{ SubjectID: number; SubjectName: string }>(
      'SELECT "SubjectID", "SubjectName" FROM "Subject" WHERE "SubjectID" = ?',
      [sId]
    );
    if (!subject) {
      res.status(404).json({ error: 'Subject not found.' });
      return;
    }

    // Find all sections belonging to courses mapped to this subject
    const targetSections = await db.query<{ SectionID: number }>(
      `SELECT DISTINCT s."SectionID"
       FROM "Section" s
       JOIN "CourseSubject" cs ON cs."CourseID" = s."CourseID"
       WHERE cs."SubjectID" = ?`,
      [sId]
    );

    if (targetSections.length === 0) {
      const courseLinkCount = await db.queryOne<{ c: number }>(
        'SELECT COUNT(*) AS c FROM "CourseSubject" WHERE "SubjectID" = ?',
        [sId]
      );
      if ((courseLinkCount?.c ?? 0) === 0) {
        res.status(400).json({
          error: `Link "${subject.SubjectName}" to at least one Course under Catalog & Faculty before assigning a teacher.`,
        });
        return;
      }
      res.status(400).json({
        error: `No sections exist yet for the courses taking "${subject.SubjectName}". Add a section first.`,
      });
      return;
    }

    // Assign this teacher as the owner of the subject across all sections of courses taking it
    await db.execute('DELETE FROM "SectionSubject" WHERE "SubjectID" = ?', [sId]);
    for (const sec of targetSections) {
      await db.execute(
        'INSERT INTO "SectionSubject" ("SectionID", "SubjectID", "TeacherID") VALUES (?, ?, ?)',
        [sec.SectionID, sId, tId]
      );
    }

    await recordLog({
      teacherId: tId,
      adminId: admin.id,
      reason: `Assigned subject "${subject.SubjectName}" to ${teacher.Name} (${targetSections.length} sections)`,
      actionType: 'ADD',
      affectedTable: 'SectionSubject',
      affectedRecordId: sId,
      status: 'Approved',
    });

    res.status(201).json({ ok: true, sectionsLinked: targetSections.length });
  })
);

apiRouter.delete(
  '/teacher-subjects',
  requireAdmin,
  asyncRoute(async (req, res) => {
    const admin = req.authUser!;
    const tId = Number(req.body?.teacherId ?? req.query.teacherId);
    const sId = Number(req.body?.subjectId ?? req.query.subjectId);
    if (!tId || !sId) {
      res.status(400).json({ error: 'Teacher and subject are required.' });
      return;
    }

    await db.execute(
      'DELETE FROM "SectionSubject" WHERE "TeacherID" = ? AND "SubjectID" = ?',
      [tId, sId]
    );

    await recordLog({
      teacherId: tId,
      adminId: admin.id,
      reason: `Unassigned Subject #${sId} from Teacher #${tId}`,
      actionType: 'DELETE',
      affectedTable: 'SectionSubject',
      affectedRecordId: sId,
      status: 'Approved',
    });

    res.json({ ok: true });
  })
);

apiRouter.get(
  '/teachers',
  requireAdmin,
  asyncRoute(async (_req, res) => {
    const rows = await db.query(
      `SELECT
        t."TeacherID",
        t."Name",
        t."Email",
        COUNT(DISTINCT ss."SectionID") AS section_count,
        COUNT(DISTINCT CASE WHEN st."Status" = 'Active' THEN st."StudentID" END) AS student_count
      FROM "Teacher" t
      LEFT JOIN "SectionSubject" ss ON ss."TeacherID" = t."TeacherID"
      LEFT JOIN "Student" st ON st."SectionID" = ss."SectionID"
      GROUP BY t."TeacherID", t."Name", t."Email"
      ORDER BY t."Name" ASC`
    );
    res.json(rows);
  })
);

apiRouter.post(
  '/teachers',
  requireAdmin,
  asyncRoute(async (req, res) => {
    const { name, email, password } = req.body as {
      name?: string;
      email?: string;
      password?: string;
    };
    if (!name?.trim() || !email?.trim() || !password) {
      res.status(400).json({ error: 'Name, email, and initial password are required.' });
      return;
    }
    if (password.length < 6) {
      res.status(400).json({ error: 'Password must be at least 6 characters long.' });
      return;
    }
    const normalizedEmail = email.trim().toLowerCase();
    const existingTeacher = await db.queryOne(
      'SELECT "TeacherID" FROM "Teacher" WHERE lower("Email") = ?',
      [normalizedEmail]
    );
    const existingAdmin = await db.queryOne(
      'SELECT "AdminID" FROM "Admin" WHERE lower("Email") = ?',
      [normalizedEmail]
    );
    if (existingTeacher || existingAdmin) {
      res.status(409).json({ error: 'An account with this email already exists.' });
      return;
    }
    const info = await db.execute(
      'INSERT INTO "Teacher" ("Name", "Email", "Password") VALUES (?, ?, ?)',
      [name.trim(), normalizedEmail, hashPassword(password)]
    );
    await recordLog({
      adminId: req.authUser!.id,
      reason: `Added faculty member ${name.trim()}`,
      actionType: 'ADD',
      affectedTable: 'Teacher',
      affectedRecordId: info.insertId,
      status: 'Approved',
    });
    res.status(201).json(
      await db.queryOne(
        'SELECT "TeacherID", "Name", "Email", 0 AS section_count, 0 AS student_count FROM "Teacher" WHERE "TeacherID" = ?',
        [info.insertId]
      )
    );
  })
);

// ==================== SECTIONS (LAYER 2) ====================

apiRouter.get(
  '/sections',
  requireAuth,
  asyncRoute(async (req, res) => {
    const user = req.authUser!;
    const { sortBy, sortDir, search, courseId } = req.query as Record<string, string | undefined>;

    const sortMap: Record<string, string> = {
      SectionName: 's."SectionName"',
      CourseName: 'c."CourseName"',
      student_count: 'student_count',
    };
    const orderCol = sortMap[sortBy || 'SectionName'] || 's."SectionName"';
    const dir = sortDir === 'desc' ? 'DESC' : 'ASC';

    const conditions: string[] = ['1=1'];
    const args: Array<string | number> = [];

    if (user.role === 'teacher') {
      conditions.push(
        'EXISTS (SELECT 1 FROM "SectionSubject" ss2 WHERE ss2."SectionID" = s."SectionID" AND ss2."TeacherID" = ?)'
      );
      args.push(user.id);
    }
    if (courseId && courseId !== 'all') {
      conditions.push('s."CourseID" = ?');
      args.push(Number(courseId));
    }
    if (search?.trim()) {
      const q = `%${search.trim().toLowerCase()}%`;
      conditions.push('(lower(s."SectionName") LIKE ? OR lower(c."CourseName") LIKE ?)');
      args.push(q, q);
    }

    const teacherNamesExpr =
      getDbDriver() === 'postgres'
        ? `STRING_AGG(DISTINCT t."Name", ',')`
        : `GROUP_CONCAT(DISTINCT t."Name")`;

    const teacherJoinCond =
      user.role === 'teacher'
        ? `LEFT JOIN "SectionSubject" ss ON ss."SectionID" = s."SectionID" AND ss."TeacherID" = ${Number(user.id)}`
        : 'LEFT JOIN "SectionSubject" ss ON ss."SectionID" = s."SectionID"';

    const sql = `
      SELECT
        s."SectionID",
        s."CourseID",
        s."SectionName",
        c."CourseName",
        ${teacherNamesExpr} AS teacher_names,
        COUNT(DISTINCT CASE WHEN st."Status" = 'Active' THEN st."StudentID" END) AS student_count,
        COUNT(DISTINCT ss."SectionSubjectID") AS subject_count
      FROM "Section" s
      JOIN "Course" c ON c."CourseID" = s."CourseID"
      ${teacherJoinCond}
      LEFT JOIN "Teacher" t ON t."TeacherID" = ss."TeacherID"
      LEFT JOIN "Student" st ON st."SectionID" = s."SectionID"
      WHERE ${conditions.join(' AND ')}
      GROUP BY s."SectionID", s."CourseID", s."SectionName", c."CourseName"
      ORDER BY ${orderCol} ${dir}, s."SectionID" ASC
    `;
    res.json(await db.query(sql, args));
  })
);

apiRouter.post(
  '/sections',
  requireAdmin,
  asyncRoute(async (req, res) => {
    const admin = req.authUser!;
    const { sectionName, courseId, reason } = req.body as {
      sectionName?: string;
      courseId?: number;
      reason?: string;
    };

    if (!sectionName?.trim() || !courseId) {
      res.status(400).json({ error: 'Section name and course are required.' });
      return;
    }

    const info = await db.execute(
      'INSERT INTO "Section" ("CourseID", "SectionName") VALUES (?, ?)',
      [Number(courseId), sectionName.trim().toUpperCase()]
    );
    const sectionId = info.insertId;

    // Inherit each course subject's currently assigned teacher automatically
    const courseSubRows = await db.query<{ SubjectID: number }>(
      'SELECT "SubjectID" FROM "CourseSubject" WHERE "CourseID" = ?',
      [Number(courseId)]
    );
    for (const cs of courseSubRows) {
      const assigned = await db.queryOne<{ TeacherID: number }>(
        'SELECT "TeacherID" FROM "SectionSubject" WHERE "SubjectID" = ? LIMIT 1',
        [cs.SubjectID]
      );
      if (assigned) {
        await db.execute(
          'INSERT INTO "SectionSubject" ("SectionID", "SubjectID", "TeacherID") VALUES (?, ?, ?)',
          [sectionId, cs.SubjectID, assigned.TeacherID]
        );
      }
    }

    await recordLog({
      teacherId: null,
      adminId: admin.id,
      reason: reason?.trim() || `Opened section ${sectionName.trim().toUpperCase()}`,
      actionType: 'ADD',
      affectedTable: 'Section',
      affectedRecordId: sectionId,
      status: 'Approved',
    });

    const created = await db.queryOne(
      `SELECT s.*, c."CourseName"
       FROM "Section" s
       JOIN "Course" c ON c."CourseID" = s."CourseID"
       WHERE s."SectionID" = ?`,
      [sectionId]
    );
    res.status(201).json(created);
  })
);

apiRouter.put(
  '/sections/:id',
  requireAdmin,
  asyncRoute(async (req, res) => {
    const user = req.authUser!;
    const sectionId = Number(req.params.id);
    const existing = await verifySectionAccess(sectionId, user, res);
    if (!existing) return;

    const { sectionName, courseId, reason } = req.body as {
      sectionName?: string;
      courseId?: number;
      reason?: string;
    };

    if (!sectionName?.trim() || !courseId) {
      res.status(400).json({ error: 'Section name and course are required.' });
      return;
    }

    await db.execute(
      'UPDATE "Section" SET "SectionName" = ?, "CourseID" = ? WHERE "SectionID" = ?',
      [sectionName.trim().toUpperCase(), Number(courseId), sectionId]
    );

    await recordLog({
      teacherId: user.role === 'teacher' ? user.id : null,
      adminId: user.role === 'admin' ? user.id : null,
      reason: reason?.trim() || 'Updated section details',
      actionType: 'EDIT',
      affectedTable: 'Section',
      affectedRecordId: sectionId,
      status: user.role === 'admin' ? 'Approved' : reason?.trim() ? 'Pending' : 'Logged',
    });

    res.json(await db.queryOne('SELECT * FROM "Section" WHERE "SectionID" = ?', [sectionId]));
  })
);

apiRouter.delete(
  '/sections/:id',
  requireAdmin,
  asyncRoute(async (req, res) => {
    const user = req.authUser!;
    const sectionId = Number(req.params.id);
    const existing = await verifySectionAccess(sectionId, user, res);
    if (!existing) return;

    const reason = (req.body?.reason as string | undefined) || (req.query.reason as string | undefined);
    if (!reason || reason.trim().length < 3) {
      res.status(400).json({
        error: 'A valid reason (at least 3 characters) is required to delete a section.',
      });
      return;
    }

    const activeStu = await db.queryOne<{ c: number }>(
      `SELECT COUNT(*) AS c FROM "Student" WHERE "SectionID" = ? AND "Status" = 'Active'`,
      [sectionId]
    );
    if ((activeStu?.c ?? 0) > 0) {
      res.status(400).json({
        error:
          'This section still has active students. Transfer or archive its students before deleting the section.',
      });
      return;
    }

    const stuRows = await db.query<{ StudentID: number }>(
      'SELECT "StudentID" FROM "Student" WHERE "SectionID" = ?',
      [sectionId]
    );
    if (stuRows.length > 0) {
      const stuIds = stuRows.map((r) => r.StudentID);
      const ph = stuIds.map(() => '?').join(',');
      await db.execute(`DELETE FROM "StudentScore" WHERE "StudentID" IN (${ph})`, stuIds);
      await db.execute(`DELETE FROM "Attendance" WHERE "StudentID" IN (${ph})`, stuIds);
      await db.execute('DELETE FROM "Student" WHERE "SectionID" = ?', [sectionId]);
    }
    await db.execute('DELETE FROM "SectionSubject" WHERE "SectionID" = ?', [sectionId]);
    await db.execute('DELETE FROM "Section" WHERE "SectionID" = ?', [sectionId]);

    await recordLog({
      teacherId: user.role === 'teacher' ? user.id : null,
      adminId: user.role === 'admin' ? user.id : null,
      reason: reason.trim(),
      actionType: 'DELETE',
      affectedTable: 'Section',
      affectedRecordId: sectionId,
      status: user.role === 'admin' ? 'Approved' : 'Pending',
    });

    res.json({ ok: true });
  })
);

// Section Subjects
apiRouter.get(
  '/section-subjects',
  requireAuth,
  asyncRoute(async (req, res) => {
    const user = req.authUser!;
    const { sectionId } = req.query as { sectionId?: string };

    const conditions = ['1=1'];
    const args: Array<string | number> = [];

    if (user.role === 'teacher') {
      conditions.push('ss."TeacherID" = ?');
      args.push(user.id);
    }
    if (sectionId && sectionId !== 'all') {
      conditions.push('ss."SectionID" = ?');
      args.push(Number(sectionId));
    }

    const rows = await db.query(
      `SELECT
        ss.*,
        s."SectionName",
        c."CourseName",
        sub."SubjectName",
        t."Name" AS "TeacherName"
      FROM "SectionSubject" ss
      JOIN "Section" s ON s."SectionID" = ss."SectionID"
      JOIN "Course" c ON c."CourseID" = s."CourseID"
      JOIN "Subject" sub ON sub."SubjectID" = ss."SubjectID"
      JOIN "Teacher" t ON t."TeacherID" = ss."TeacherID"
      WHERE ${conditions.join(' AND ')}
      ORDER BY s."SectionName" ASC, sub."SubjectName" ASC`,
      args
    );
    res.json(rows);
  })
);

apiRouter.post(
  '/section-subjects',
  requireAdmin,
  asyncRoute(async (req, res) => {
    const admin = req.authUser!;
    const { sectionId, subjectId, teacherId } = req.body as {
      sectionId?: number;
      subjectId?: number;
      teacherId?: number;
    };
    if (!sectionId || !subjectId || !teacherId) {
      res.status(400).json({ error: 'Section, subject, and assigned teacher are required.' });
      return;
    }
    const sec = await verifySectionAccess(Number(sectionId), admin, res);
    if (!sec) return;

    const assignedTeacher = Number(teacherId);
    const exists = await db.queryOne(
      'SELECT "SectionSubjectID" FROM "SectionSubject" WHERE "SectionID" = ? AND "SubjectID" = ? AND "TeacherID" = ?',
      [Number(sectionId), Number(subjectId), assignedTeacher]
    );
    if (exists) {
      res.status(409).json({ error: 'Subject is already assigned to this section for this teacher.' });
      return;
    }

    const info = await db.execute(
      'INSERT INTO "SectionSubject" ("SectionID", "SubjectID", "TeacherID") VALUES (?, ?, ?)',
      [Number(sectionId), Number(subjectId), assignedTeacher]
    );
    await recordLog({
      teacherId: assignedTeacher,
      adminId: admin.id,
      reason: `Assigned Subject #${subjectId} to Section #${sectionId}`,
      actionType: 'ADD',
      affectedTable: 'SectionSubject',
      affectedRecordId: info.insertId,
      status: 'Approved',
    });
    res.status(201).json({ SectionSubjectID: info.insertId });
  })
);

apiRouter.delete(
  '/section-subjects/:id',
  requireAdmin,
  asyncRoute(async (req, res) => {
    const admin = req.authUser!;
    const id = Number(req.params.id);
    const existing = await db.queryOne<{
      SectionSubjectID: number;
      SectionID: number;
      SubjectID: number;
      TeacherID: number;
    }>('SELECT * FROM "SectionSubject" WHERE "SectionSubjectID" = ?', [id]);
    if (!existing) {
      res.status(404).json({ error: 'Section subject assignment not found.' });
      return;
    }
    await db.execute('DELETE FROM "SectionSubject" WHERE "SectionSubjectID" = ?', [id]);
    await recordLog({
      teacherId: existing.TeacherID,
      adminId: admin.id,
      reason: `Removed Subject #${existing.SubjectID} assignment from Section #${existing.SectionID}`,
      actionType: 'DELETE',
      affectedTable: 'SectionSubject',
      affectedRecordId: id,
      status: 'Approved',
    });
    res.json({ ok: true });
  })
);

// ==================== STUDENTS (ADMIN ENROLLMENT, SHARED READ) ====================

apiRouter.get(
  '/students',
  requireAuth,
  asyncRoute(async (req, res) => {
    const user = req.authUser!;
    const { sectionId, search, sortBy, sortDir, status } = req.query as Record<
      string,
      string | undefined
    >;

    const conditions: string[] = [];
    const args: Array<string | number> = [];

    if (status && status !== 'all') {
      conditions.push('st."Status" = ?');
      args.push(status);
    } else if (!status) {
      conditions.push(`st."Status" = 'Active'`);
    }

    if (user.role === 'teacher') {
      conditions.push(
        'EXISTS (SELECT 1 FROM "SectionSubject" ss WHERE ss."SectionID" = st."SectionID" AND ss."TeacherID" = ?)'
      );
      args.push(user.id);
    }
    if (sectionId && sectionId !== 'all') {
      conditions.push('st."SectionID" = ?');
      args.push(Number(sectionId));
    }
    if (search?.trim()) {
      const q = `%${search.trim().toLowerCase()}%`;
      conditions.push(
        `(lower(st."Name") LIKE ? OR lower(COALESCE(st."Email", '')) LIKE ? OR lower(s."SectionName") LIKE ?)`
      );
      args.push(q, q, q);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const baseStudents = await db.query<{
      StudentID: number;
      SectionID: number;
      Name: string;
      Email: string | null;
      Status: string;
      SectionName: string;
      CourseName: string;
    }>(
      `SELECT
        st."StudentID",
        st."SectionID",
        st."Name",
        st."Email",
        st."Status",
        s."SectionName",
        c."CourseName"
      FROM "Student" st
      JOIN "Section" s ON s."SectionID" = st."SectionID"
      JOIN "Course" c ON c."CourseID" = s."CourseID"
      ${whereClause}
      ORDER BY st."Name" ASC, st."StudentID" ASC`,
      args
    );

    if (baseStudents.length === 0) {
      res.json([]);
      return;
    }

    const studentIds = baseStudents.map((s) => s.StudentID);
    const idPlaceholders = studentIds.map(() => '?').join(',');

    const scoreRows =
      user.role === 'teacher'
        ? await db.query<RawScoreRow>(
            `SELECT sc."StudentID", a."SubjectID", sc."Score", a."MaxScore"
             FROM "StudentScore" sc
             JOIN "Student" st ON st."StudentID" = sc."StudentID"
             JOIN "Assessment" a ON a."AssessmentID" = sc."AssessmentID"
             JOIN "SectionSubject" ss ON ss."SectionID" = st."SectionID" AND ss."SubjectID" = a."SubjectID"
             WHERE ss."TeacherID" = ? AND sc."StudentID" IN (${idPlaceholders})`,
            [user.id, ...studentIds]
          )
        : await db.query<RawScoreRow>(
            `SELECT sc."StudentID", a."SubjectID", sc."Score", a."MaxScore"
             FROM "StudentScore" sc
             JOIN "Assessment" a ON a."AssessmentID" = sc."AssessmentID"
             WHERE sc."StudentID" IN (${idPlaceholders})`,
            studentIds
          );

    const attendanceRows =
      user.role === 'teacher'
        ? await db.query<RawAttendanceRow>(
            `SELECT att."StudentID", att."SubjectID", att."Status"
             FROM "Attendance" att
             JOIN "Student" st ON st."StudentID" = att."StudentID"
             JOIN "SectionSubject" ss ON ss."SectionID" = st."SectionID" AND ss."SubjectID" = att."SubjectID"
             WHERE ss."TeacherID" = ? AND att."StudentID" IN (${idPlaceholders})`,
            [user.id, ...studentIds]
          )
        : await db.query<RawAttendanceRow>(
            `SELECT att."StudentID", att."SubjectID", att."Status"
             FROM "Attendance" att
             WHERE att."StudentID" IN (${idPlaceholders})`,
            studentIds
          );

    const metricsMap = computeMetricsByStudent(scoreRows, attendanceRows);

    const enriched = baseStudents.map((st) => {
      const m = metricsMap.get(st.StudentID) ?? EMPTY_STUDENT_METRICS;
      return {
        ...st,
        score_count: m.scoreCount,
        subjects_graded: m.subjectsGraded,
        avg_percentage: m.avgPercentage,
        equivalent_grade: m.equivalentGrade,
        standing: m.standing,
        absences_count: m.absentCount,
        attendance_total: m.attendanceTotal,
        attendance_rate: m.attendanceRate,
      };
    });

    const mult = sortDir === 'desc' ? -1 : 1;
    const key = sortBy || 'Name';
    enriched.sort((a, b) => {
      if (key === 'StudentID') return (a.StudentID - b.StudentID) * mult;
      if (key === 'SectionName') return a.SectionName.localeCompare(b.SectionName) * mult;
      if (key === 'absences_count') return (a.absences_count - b.absences_count) * mult;
      if (key === 'avg_percentage') {
        const av = a.avg_percentage ?? -1;
        const bv = b.avg_percentage ?? -1;
        return (av - bv) * mult;
      }
      return a.Name.localeCompare(b.Name) * mult;
    });

    res.json(enriched);
  })
);

apiRouter.get(
  '/grade-summary',
  requireAuth,
  asyncRoute(async (req, res) => {
    const user = req.authUser!;
    const { sectionId, search } = req.query as { sectionId?: string; search?: string };

    const conditions = [`st."Status" = 'Active'`];
    const args: Array<string | number> = [];

    if (user.role === 'teacher') {
      conditions.push(
        'EXISTS (SELECT 1 FROM "SectionSubject" ss WHERE ss."SectionID" = st."SectionID" AND ss."TeacherID" = ?)'
      );
      args.push(user.id);
    }
    if (sectionId && sectionId !== 'all') {
      conditions.push('st."SectionID" = ?');
      args.push(Number(sectionId));
    }
    if (search?.trim()) {
      const q = `%${search.trim().toLowerCase()}%`;
      conditions.push(
        `(lower(st."Name") LIKE ? OR lower(s."SectionName") LIKE ? OR lower(c."CourseName") LIKE ?)`
      );
      args.push(q, q, q);
    }

    const students = await db.query<{
      StudentID: number;
      Name: string;
      Email: string | null;
      SectionID: number;
      SectionName: string;
      CourseName: string;
    }>(
      `SELECT st."StudentID", st."Name", st."Email", st."SectionID", s."SectionName", c."CourseName"
       FROM "Student" st
       JOIN "Section" s ON s."SectionID" = st."SectionID"
       JOIN "Course" c ON c."CourseID" = s."CourseID"
       WHERE ${conditions.join(' AND ')}
       ORDER BY s."SectionName" ASC, st."Name" ASC`,
      args
    );

    if (students.length === 0) {
      res.json([]);
      return;
    }

    const studentIds = students.map((s) => s.StudentID);
    const idPlaceholders = studentIds.map(() => '?').join(',');

    const scoreRows =
      user.role === 'teacher'
        ? await db.query<RawScoreRow>(
            `SELECT sc."StudentID", a."SubjectID", sc."Score", a."MaxScore"
             FROM "StudentScore" sc
             JOIN "Student" st ON st."StudentID" = sc."StudentID"
             JOIN "Assessment" a ON a."AssessmentID" = sc."AssessmentID"
             JOIN "SectionSubject" ss ON ss."SectionID" = st."SectionID" AND ss."SubjectID" = a."SubjectID"
             WHERE ss."TeacherID" = ? AND sc."StudentID" IN (${idPlaceholders})`,
            [user.id, ...studentIds]
          )
        : await db.query<RawScoreRow>(
            `SELECT sc."StudentID", a."SubjectID", sc."Score", a."MaxScore"
             FROM "StudentScore" sc
             JOIN "Assessment" a ON a."AssessmentID" = sc."AssessmentID"
             WHERE sc."StudentID" IN (${idPlaceholders})`,
            studentIds
          );

    const attendanceRows =
      user.role === 'teacher'
        ? await db.query<RawAttendanceRow>(
            `SELECT att."StudentID", att."SubjectID", att."Status"
             FROM "Attendance" att
             JOIN "Student" st ON st."StudentID" = att."StudentID"
             JOIN "SectionSubject" ss ON ss."SectionID" = st."SectionID" AND ss."SubjectID" = att."SubjectID"
             WHERE ss."TeacherID" = ? AND att."StudentID" IN (${idPlaceholders})`,
            [user.id, ...studentIds]
          )
        : await db.query<RawAttendanceRow>(
            `SELECT att."StudentID", att."SubjectID", att."Status"
             FROM "Attendance" att
             WHERE att."StudentID" IN (${idPlaceholders})`,
            studentIds
          );

    const metricsMap = computeMetricsByStudent(scoreRows, attendanceRows);

    const summaryRows = students.map((st) => {
      const m = metricsMap.get(st.StudentID) ?? EMPTY_STUDENT_METRICS;
      return {
        StudentID: st.StudentID,
        Name: st.Name,
        Email: st.Email,
        SectionID: st.SectionID,
        SectionName: st.SectionName,
        CourseName: st.CourseName,
        subjectsGraded: m.subjectsGraded,
        scoreCount: m.scoreCount,
        totalEarned: m.totalEarned,
        totalMax: m.totalMax,
        avgPercentage: m.avgPercentage,
        equivalentGrade: m.equivalentGrade,
        standing: m.standing,
        attendanceTotal: m.attendanceTotal,
        attendanceRate: m.attendanceRate,
        absencesCount: m.absentCount,
      };
    });

    res.json(summaryRows);
  })
);

apiRouter.get(
  '/students/:id/report',
  requireAuth,
  asyncRoute(async (req, res) => {
    const user = req.authUser!;
    const studentId = Number(req.params.id);

    const student = await db.queryOne<{
      StudentID: number;
      Name: string;
      Email: string | null;
      Status: string;
      SectionID: number;
      SectionName: string;
      CourseName: string;
    }>(
      `SELECT st."StudentID", st."Name", st."Email", st."Status", st."SectionID", s."SectionName", c."CourseName"
       FROM "Student" st
       JOIN "Section" s ON s."SectionID" = st."SectionID"
       JOIN "Course" c ON c."CourseID" = s."CourseID"
       WHERE st."StudentID" = ?`,
      [studentId]
    );
    if (!student) {
      res.status(404).json({ error: 'Student not found.' });
      return;
    }
    if (!(await verifySectionAccess(student.SectionID, user, res))) return;

    const enrolledSubjects = await db.query<{
      SubjectID: number;
      SubjectName: string;
      TeacherName: string | null;
    }>(
      user.role === 'teacher'
        ? `SELECT sub."SubjectID", sub."SubjectName", t."Name" AS "TeacherName"
           FROM "SectionSubject" ss
           JOIN "Subject" sub ON sub."SubjectID" = ss."SubjectID"
           JOIN "Teacher" t ON t."TeacherID" = ss."TeacherID"
           WHERE ss."SectionID" = ? AND ss."TeacherID" = ?
           ORDER BY sub."SubjectName" ASC`
        : `SELECT sub."SubjectID", sub."SubjectName", t."Name" AS "TeacherName"
           FROM "SectionSubject" ss
           JOIN "Subject" sub ON sub."SubjectID" = ss."SubjectID"
           JOIN "Teacher" t ON t."TeacherID" = ss."TeacherID"
           WHERE ss."SectionID" = ?
           ORDER BY sub."SubjectName" ASC`,
      user.role === 'teacher' ? [student.SectionID, user.id] : [student.SectionID]
    );

    const scores = await db.query<{
      ScoreID: number;
      AssessmentID: number;
      StudentID: number;
      Score: number;
      Remarks: string | null;
      SubjectID: number;
      SubjectName: string;
      AssessmentTitle: string;
      AssessmentType: string;
      MaxScore: number;
    }>(
      user.role === 'teacher'
        ? `SELECT
            sc."ScoreID", sc."AssessmentID", sc."StudentID", sc."Score", sc."Remarks",
            a."SubjectID", sub."SubjectName", a."Title" AS "AssessmentTitle",
            a."AssessmentType", a."MaxScore"
           FROM "StudentScore" sc
           JOIN "Assessment" a ON a."AssessmentID" = sc."AssessmentID"
           JOIN "Subject" sub ON sub."SubjectID" = a."SubjectID"
           JOIN "SectionSubject" ss ON ss."SectionID" = ? AND ss."SubjectID" = a."SubjectID"
           WHERE sc."StudentID" = ? AND ss."TeacherID" = ?
           ORDER BY sub."SubjectName" ASC, a."AssessmentID" ASC`
        : `SELECT
            sc."ScoreID", sc."AssessmentID", sc."StudentID", sc."Score", sc."Remarks",
            a."SubjectID", sub."SubjectName", a."Title" AS "AssessmentTitle",
            a."AssessmentType", a."MaxScore"
           FROM "StudentScore" sc
           JOIN "Assessment" a ON a."AssessmentID" = sc."AssessmentID"
           JOIN "Subject" sub ON sub."SubjectID" = a."SubjectID"
           WHERE sc."StudentID" = ?
           ORDER BY sub."SubjectName" ASC, a."AssessmentID" ASC`,
      user.role === 'teacher' ? [student.SectionID, studentId, user.id] : [studentId]
    );

    const attendanceRows = await db.query<RawAttendanceRow>(
      user.role === 'teacher'
        ? `SELECT att."StudentID", att."SubjectID", att."Status"
           FROM "Attendance" att
           JOIN "SectionSubject" ss ON ss."SectionID" = ? AND ss."SubjectID" = att."SubjectID"
           WHERE att."StudentID" = ? AND ss."TeacherID" = ?`
        : `SELECT att."StudentID", att."SubjectID", att."Status"
           FROM "Attendance" att
           WHERE att."StudentID" = ?`,
      user.role === 'teacher' ? [student.SectionID, studentId, user.id] : [studentId]
    );

    const subjectMap = new Map<
      number,
      {
        SubjectID: number;
        SubjectName: string;
        TeacherName: string | null;
        gradedCount: number;
        totalEarned: number;
        totalMax: number;
      }
    >();

    for (const sub of enrolledSubjects) {
      subjectMap.set(sub.SubjectID, {
        SubjectID: sub.SubjectID,
        SubjectName: sub.SubjectName,
        TeacherName: sub.TeacherName,
        gradedCount: 0,
        totalEarned: 0,
        totalMax: 0,
      });
    }

    for (const sc of scores) {
      let item = subjectMap.get(sc.SubjectID);
      if (!item) {
        item = {
          SubjectID: sc.SubjectID,
          SubjectName: sc.SubjectName,
          TeacherName: null,
          gradedCount: 0,
          totalEarned: 0,
          totalMax: 0,
        };
        subjectMap.set(sc.SubjectID, item);
      }
      item.gradedCount += 1;
      item.totalEarned += Number(sc.Score);
      item.totalMax += Number(sc.MaxScore);
    }

    const subjectSummaries = Array.from(subjectMap.values())
      .map((item) => {
        const averagePct = item.totalMax > 0 ? round1((item.totalEarned / item.totalMax) * 100) : null;
        return {
          ...item,
          totalEarned: round1(item.totalEarned),
          totalMax: round1(item.totalMax),
          averagePct,
          equivalentGrade: getEquivalentGrade(averagePct),
          standing: getStanding(averagePct),
        };
      })
      .sort((a, b) => a.SubjectName.localeCompare(b.SubjectName));

    const metrics =
      computeMetricsByStudent(
        scores.map((s) => ({
          StudentID: s.StudentID,
          SubjectID: s.SubjectID,
          Score: s.Score,
          MaxScore: s.MaxScore,
        })),
        attendanceRows
      ).get(studentId) ?? EMPTY_STUDENT_METRICS;

    res.json({
      student,
      summary: {
        overallAverage: metrics.avgPercentage,
        equivalentGrade: metrics.equivalentGrade,
        standing: metrics.standing,
        subjectsGraded: metrics.subjectsGraded,
        totalAssessmentsGraded: metrics.scoreCount,
        attendanceRate: metrics.attendanceRate,
        totalAttendanceSessions: metrics.attendanceTotal,
        presentCount: metrics.presentCount,
        lateCount: metrics.lateCount,
        excusedCount: metrics.excusedCount,
        absentCount: metrics.absentCount,
      },
      subjectSummaries,
      scores: scores.map((s) => ({
        ...s,
        StudentName: student.Name,
        SectionID: student.SectionID,
        SectionName: student.SectionName,
      })),
    });
  })
);

apiRouter.post(
  '/students',
  requireAdmin,
  asyncRoute(async (req, res) => {
    const admin = req.authUser!;
    const { name, email, sectionId, reason } = req.body as {
      name?: string;
      email?: string;
      sectionId?: number;
      reason?: string;
    };

    if (!name?.trim() || !sectionId) {
      res.status(400).json({ error: 'Student name and section are required.' });
      return;
    }

    const sec = await verifySectionAccess(Number(sectionId), admin, res);
    if (!sec) return;

    const cleanEmail = email?.trim() ? email.trim().toLowerCase() : null;

    try {
      const info = await db.execute(
        `INSERT INTO "Student" ("SectionID", "Name", "Email", "Status") VALUES (?, ?, ?, 'Active')`,
        [Number(sectionId), name.trim(), cleanEmail]
      );

      await recordLog({
        adminId: admin.id,
        reason: reason?.trim() || `Enrolled ${name.trim()} in ${sec.SectionName}`,
        actionType: 'ADD',
        affectedTable: 'Student',
        affectedRecordId: info.insertId,
        status: 'Approved',
      });

      res
        .status(201)
        .json(await db.queryOne('SELECT * FROM "Student" WHERE "StudentID" = ?', [info.insertId]));
    } catch {
      res.status(409).json({ error: 'A student with this email already exists.' });
    }
  })
);

apiRouter.put(
  '/students/:id',
  requireAdmin,
  asyncRoute(async (req, res) => {
    const admin = req.authUser!;
    const studentId = Number(req.params.id);

    const existing = await db.queryOne<{ StudentID: number; SectionID: number }>(
      'SELECT "StudentID", "SectionID" FROM "Student" WHERE "StudentID" = ?',
      [studentId]
    );
    if (!existing) {
      res.status(404).json({ error: 'Student not found.' });
      return;
    }

    const { name, email, sectionId, status, reason } = req.body as {
      name?: string;
      email?: string;
      sectionId?: number;
      status?: string;
      reason?: string;
    };

    if (!name?.trim() || !sectionId) {
      res.status(400).json({ error: 'Student name and section are required.' });
      return;
    }
    if (!(await verifySectionAccess(Number(sectionId), admin, res))) return;

    const allowedStatuses = ['Active', 'Archived', 'Deleted'];
    const nextStatus = status?.trim() && allowedStatuses.includes(status.trim()) ? status.trim() : 'Active';

    const cleanEmail = email?.trim() ? email.trim().toLowerCase() : null;
    try {
      await db.execute(
        'UPDATE "Student" SET "Name" = ?, "Email" = ?, "SectionID" = ?, "Status" = ? WHERE "StudentID" = ?',
        [name.trim(), cleanEmail, Number(sectionId), nextStatus, studentId]
      );
    } catch {
      res.status(409).json({ error: 'Student email conflicts with another record.' });
      return;
    }

    await recordLog({
      adminId: admin.id,
      reason: reason?.trim() || 'Updated student enrollment details',
      actionType: 'EDIT',
      affectedTable: 'Student',
      affectedRecordId: studentId,
      status: 'Approved',
    });

    res.json(await db.queryOne('SELECT * FROM "Student" WHERE "StudentID" = ?', [studentId]));
  })
);

apiRouter.delete(
  '/students/:id',
  requireAdmin,
  asyncRoute(async (req, res) => {
    const admin = req.authUser!;
    const studentId = Number(req.params.id);

    const existing = await db.queryOne<{ StudentID: number; SectionID: number }>(
      'SELECT "StudentID", "SectionID" FROM "Student" WHERE "StudentID" = ?',
      [studentId]
    );
    if (!existing) {
      res.status(404).json({ error: 'Student not found.' });
      return;
    }

    const reason = (req.body?.reason as string | undefined) || (req.query.reason as string | undefined);
    if (!reason || reason.trim().length < 3) {
      res.status(400).json({
        error: 'A valid reason (at least 3 characters) is required to archive a student.',
      });
      return;
    }

    await db.execute(`UPDATE "Student" SET "Status" = 'Archived' WHERE "StudentID" = ?`, [
      studentId,
    ]);

    await recordLog({
      adminId: admin.id,
      reason: reason.trim(),
      actionType: 'DELETE',
      affectedTable: 'Student',
      affectedRecordId: studentId,
      status: 'Approved',
    });

    res.json({ ok: true });
  })
);

// ==================== ASSESSMENTS, STUDENT SCORES & ATTENDANCE (TEACHER WRITE, ADMIN READ-ONLY) ====================

apiRouter.get(
  '/assessments',
  requireAuth,
  asyncRoute(async (req, res) => {
    const user = req.authUser!;
    const { subjectId } = req.query as { subjectId?: string };

    const conditions = ['1=1'];
    const args: Array<string | number> = [];

    if (user.role === 'teacher') {
      conditions.push(
        'EXISTS (SELECT 1 FROM "SectionSubject" ss WHERE ss."SubjectID" = a."SubjectID" AND ss."TeacherID" = ?)'
      );
      args.push(user.id);
    }
    if (subjectId && subjectId !== 'all') {
      conditions.push('a."SubjectID" = ?');
      args.push(Number(subjectId));
    }

    const rows = await db.query(
      `SELECT
        a."AssessmentID",
        a."SubjectID",
        a."Title",
        a."MaxScore",
        a."AssessmentType",
        sub."SubjectName",
        COUNT(sc."ScoreID") AS graded_count
      FROM "Assessment" a
      JOIN "Subject" sub ON sub."SubjectID" = a."SubjectID"
      LEFT JOIN "StudentScore" sc ON sc."AssessmentID" = a."AssessmentID"
      WHERE ${conditions.join(' AND ')}
      GROUP BY a."AssessmentID", a."SubjectID", a."Title", a."MaxScore", a."AssessmentType", sub."SubjectName"
      ORDER BY sub."SubjectName" ASC, a."AssessmentID" DESC`,
      args
    );
    res.json(rows);
  })
);

apiRouter.post(
  '/assessments',
  requireTeacher,
  asyncRoute(async (req, res) => {
    const teacher = req.authUser!;
    const { subjectId, title, maxScore, assessmentType, reason } = req.body as {
      subjectId?: number;
      title?: string;
      maxScore?: number;
      assessmentType?: string;
      reason?: string;
    };

    if (!subjectId || !title?.trim() || !maxScore || Number(maxScore) <= 0 || !assessmentType?.trim()) {
      res.status(400).json({ error: 'Subject, title, type, and positive max score are required.' });
      return;
    }

    const teaches = await db.queryOne(
      'SELECT "SectionSubjectID" FROM "SectionSubject" WHERE "SubjectID" = ? AND "TeacherID" = ? LIMIT 1',
      [Number(subjectId), teacher.id]
    );
    if (!teaches) {
      res.status(403).json({ error: 'Access denied: you do not teach this subject.' });
      return;
    }

    const info = await db.execute(
      'INSERT INTO "Assessment" ("SubjectID", "Title", "MaxScore", "AssessmentType") VALUES (?, ?, ?, ?)',
      [Number(subjectId), title.trim(), Number(maxScore), assessmentType.trim()]
    );

    await recordLog({
      teacherId: teacher.id,
      reason: reason?.trim() || `Created assessment ${title.trim()}`,
      actionType: 'ADD',
      affectedTable: 'Assessment',
      affectedRecordId: info.insertId,
      status: 'Logged',
    });

    res.status(201).json(
      await db.queryOne('SELECT * FROM "Assessment" WHERE "AssessmentID" = ?', [info.insertId])
    );
  })
);

apiRouter.put(
  '/assessments/:id',
  requireTeacher,
  asyncRoute(async (req, res) => {
    const teacher = req.authUser!;
    const assessmentId = Number(req.params.id);
    const { title, maxScore, assessmentType, reason } = req.body as {
      title?: string;
      maxScore?: number;
      assessmentType?: string;
      reason?: string;
    };

    const existing = await db.queryOne<{
      AssessmentID: number;
      SubjectID: number;
      Title: string;
    }>('SELECT "AssessmentID", "SubjectID", "Title" FROM "Assessment" WHERE "AssessmentID" = ?', [
      assessmentId,
    ]);
    if (!existing) {
      res.status(404).json({ error: 'Assessment not found.' });
      return;
    }

    const teaches = await db.queryOne(
      'SELECT "SectionSubjectID" FROM "SectionSubject" WHERE "SubjectID" = ? AND "TeacherID" = ? LIMIT 1',
      [existing.SubjectID, teacher.id]
    );
    if (!teaches) {
      res.status(403).json({ error: 'Access denied: you do not teach this subject.' });
      return;
    }

    if (!title?.trim() || !maxScore || Number(maxScore) <= 0 || !assessmentType?.trim()) {
      res.status(400).json({ error: 'Title, type, and positive max score are required.' });
      return;
    }

    const highestScore = await db.queryOne<{ max_sc: number | null }>(
      'SELECT MAX("Score") AS max_sc FROM "StudentScore" WHERE "AssessmentID" = ?',
      [assessmentId]
    );
    if (highestScore?.max_sc !== null && highestScore?.max_sc !== undefined && Number(maxScore) < Number(highestScore.max_sc)) {
      res.status(400).json({
        error: `Max score cannot be lower than an already recorded score (${highestScore.max_sc}).`,
      });
      return;
    }

    await db.execute(
      'UPDATE "Assessment" SET "Title" = ?, "MaxScore" = ?, "AssessmentType" = ? WHERE "AssessmentID" = ?',
      [title.trim(), Number(maxScore), assessmentType.trim(), assessmentId]
    );

    await recordLog({
      teacherId: teacher.id,
      reason: reason?.trim() || `Updated assessment ${title.trim()}`,
      actionType: 'EDIT',
      affectedTable: 'Assessment',
      affectedRecordId: assessmentId,
      status: 'Logged',
    });

    res.json(await db.queryOne('SELECT * FROM "Assessment" WHERE "AssessmentID" = ?', [assessmentId]));
  })
);

apiRouter.delete(
  '/assessments/:id',
  requireTeacher,
  asyncRoute(async (req, res) => {
    const teacher = req.authUser!;
    const assessmentId = Number(req.params.id);
    const reason = (req.body?.reason as string | undefined) || (req.query.reason as string | undefined);

    const existing = await db.queryOne<{ AssessmentID: number; SubjectID: number; Title: string }>(
      'SELECT "AssessmentID", "SubjectID", "Title" FROM "Assessment" WHERE "AssessmentID" = ?',
      [assessmentId]
    );
    if (!existing) {
      res.status(404).json({ error: 'Assessment not found.' });
      return;
    }

    const teaches = await db.queryOne(
      'SELECT "SectionSubjectID" FROM "SectionSubject" WHERE "SubjectID" = ? AND "TeacherID" = ? LIMIT 1',
      [existing.SubjectID, teacher.id]
    );
    if (!teaches) {
      res.status(403).json({ error: 'Access denied: you do not teach this subject.' });
      return;
    }

    const graded = await db.queryOne<{ c: number }>(
      'SELECT COUNT(*) AS c FROM "StudentScore" WHERE "AssessmentID" = ?',
      [assessmentId]
    );
    if ((graded?.c ?? 0) > 0) {
      res.status(400).json({
        error: 'Cannot delete an assessment that already has recorded student scores.',
      });
      return;
    }

    if (!reason || reason.trim().length < 3) {
      res.status(400).json({ error: 'A valid reason (at least 3 characters) is required.' });
      return;
    }

    await db.execute('DELETE FROM "Assessment" WHERE "AssessmentID" = ?', [assessmentId]);
    await recordLog({
      teacherId: teacher.id,
      reason: reason.trim(),
      actionType: 'DELETE',
      affectedTable: 'Assessment',
      affectedRecordId: assessmentId,
      status: 'Logged',
    });

    res.json({ ok: true });
  })
);

apiRouter.get(
  '/scores',
  requireAuth,
  asyncRoute(async (req, res) => {
    const user = req.authUser!;
    const { sectionId, studentId, subjectId, assessmentId, search, sortBy, sortDir } = req.query as Record<
      string,
      string | undefined
    >;

    const sortMap: Record<string, string> = {
      StudentName: 'st."Name"',
      SubjectName: 'sub."SubjectName"',
      AssessmentTitle: 'a."Title"',
      Score: 'sc."Score"',
      percentage: '(sc."Score" * 1.0 / a."MaxScore")',
    };
    const orderCol = sortMap[sortBy || 'StudentName'] || 'st."Name"';
    const dir = sortDir === 'desc' ? 'DESC' : 'ASC';

    const conditions = [`st."Status" = 'Active'`];
    const args: Array<string | number> = [];

    if (user.role === 'teacher') {
      conditions.push(
        'EXISTS (SELECT 1 FROM "SectionSubject" ss WHERE ss."SectionID" = st."SectionID" AND ss."SubjectID" = a."SubjectID" AND ss."TeacherID" = ?)'
      );
      args.push(user.id);
    }
    if (sectionId && sectionId !== 'all') {
      conditions.push('st."SectionID" = ?');
      args.push(Number(sectionId));
    }
    if (studentId && studentId !== 'all') {
      conditions.push('sc."StudentID" = ?');
      args.push(Number(studentId));
    }
    if (subjectId && subjectId !== 'all') {
      conditions.push('a."SubjectID" = ?');
      args.push(Number(subjectId));
    }
    if (assessmentId && assessmentId !== 'all') {
      conditions.push('sc."AssessmentID" = ?');
      args.push(Number(assessmentId));
    }
    if (search?.trim()) {
      const q = `%${search.trim().toLowerCase()}%`;
      conditions.push(
        `(lower(st."Name") LIKE ? OR lower(sub."SubjectName") LIKE ? OR lower(a."Title") LIKE ? OR lower(COALESCE(sc."Remarks", '')) LIKE ?)`
      );
      args.push(q, q, q, q);
    }

    const sql = `
      SELECT
        sc."ScoreID",
        sc."AssessmentID",
        sc."StudentID",
        sc."Score",
        sc."Remarks",
        st."Name" AS "StudentName",
        st."SectionID",
        s."SectionName",
        a."SubjectID",
        sub."SubjectName",
        a."Title" AS "AssessmentTitle",
        a."AssessmentType",
        a."MaxScore"
      FROM "StudentScore" sc
      JOIN "Student" st ON st."StudentID" = sc."StudentID"
      JOIN "Section" s ON s."SectionID" = st."SectionID"
      JOIN "Assessment" a ON a."AssessmentID" = sc."AssessmentID"
      JOIN "Subject" sub ON sub."SubjectID" = a."SubjectID"
      WHERE ${conditions.join(' AND ')}
      ORDER BY ${orderCol} ${dir}, sc."ScoreID" ASC
    `;
    res.json(await db.query(sql, args));
  })
);

apiRouter.post(
  '/scores',
  requireTeacher,
  asyncRoute(async (req, res) => {
    const teacher = req.authUser!;
    const { assessmentId, studentId, score, remarks, reason } = req.body as {
      assessmentId?: number;
      studentId?: number;
      score?: number;
      remarks?: string;
      reason?: string;
    };

    const numericScore = Number(score);
    if (!assessmentId || !studentId || score === undefined || Number.isNaN(numericScore) || numericScore < 0) {
      res.status(400).json({ error: 'Assessment, student, and non-negative numeric score are required.' });
      return;
    }

    const st = await db.queryOne<{ StudentID: number; SectionID: number }>(
      `SELECT "StudentID", "SectionID" FROM "Student" WHERE "StudentID" = ? AND "Status" = 'Active'`,
      [Number(studentId)]
    );
    if (!st) {
      res.status(404).json({ error: 'Student not found.' });
      return;
    }

    const assessment = await db.queryOne<{
      AssessmentID: number;
      SubjectID: number;
      Title: string;
      MaxScore: number;
    }>('SELECT "AssessmentID", "SubjectID", "Title", "MaxScore" FROM "Assessment" WHERE "AssessmentID" = ?', [
      Number(assessmentId),
    ]);
    if (!assessment) {
      res.status(404).json({ error: 'Assessment not found.' });
      return;
    }

    if (!(await verifySectionSubjectAccess(st.SectionID, assessment.SubjectID, teacher.id, res))) {
      return;
    }

    if (numericScore > Number(assessment.MaxScore)) {
      res.status(400).json({
        error: `Score cannot exceed the assessment max score of ${assessment.MaxScore}.`,
      });
      return;
    }

    const existingScore = await db.queryOne<{ ScoreID: number }>(
      'SELECT "ScoreID" FROM "StudentScore" WHERE "AssessmentID" = ? AND "StudentID" = ?',
      [Number(assessmentId), Number(studentId)]
    );

    if (existingScore) {
      if (!reason || reason.trim().length < 3) {
        res.status(400).json({
          error: 'A valid reason (at least 3 characters) is required when editing a grade score.',
        });
        return;
      }
      await db.execute('UPDATE "StudentScore" SET "Score" = ?, "Remarks" = ? WHERE "ScoreID" = ?', [
        numericScore,
        remarks?.trim() || null,
        existingScore.ScoreID,
      ]);
      await recordLog({
        teacherId: teacher.id,
        reason: reason.trim(),
        actionType: 'EDIT',
        affectedTable: 'StudentScore',
        affectedRecordId: existingScore.ScoreID,
        status: 'Pending',
      });
      res.json(
        await db.queryOne('SELECT * FROM "StudentScore" WHERE "ScoreID" = ?', [
          existingScore.ScoreID,
        ])
      );
      return;
    }

    const info = await db.execute(
      'INSERT INTO "StudentScore" ("AssessmentID", "StudentID", "Score", "Remarks") VALUES (?, ?, ?, ?)',
      [Number(assessmentId), Number(studentId), numericScore, remarks?.trim() || null]
    );
    await recordLog({
      teacherId: teacher.id,
      reason: reason?.trim() || `Recorded score on ${assessment.Title}`,
      actionType: 'ADD',
      affectedTable: 'StudentScore',
      affectedRecordId: info.insertId,
      status: 'Logged',
    });
    res
      .status(201)
      .json(await db.queryOne('SELECT * FROM "StudentScore" WHERE "ScoreID" = ?', [info.insertId]));
  })
);

apiRouter.put(
  '/scores/:id',
  requireTeacher,
  asyncRoute(async (req, res) => {
    const teacher = req.authUser!;
    const scoreId = Number(req.params.id);
    const { score, remarks, reason } = req.body as {
      score?: number;
      remarks?: string;
      reason?: string;
    };

    const existing = await db.queryOne<{
      ScoreID: number;
      StudentID: number;
      SectionID: number;
      SubjectID: number;
      MaxScore: number;
    }>(
      `SELECT sc."ScoreID", sc."StudentID", st."SectionID", a."SubjectID", a."MaxScore"
       FROM "StudentScore" sc
       JOIN "Student" st ON st."StudentID" = sc."StudentID"
       JOIN "Assessment" a ON a."AssessmentID" = sc."AssessmentID"
       WHERE sc."ScoreID" = ?`,
      [scoreId]
    );
    if (!existing) {
      res.status(404).json({ error: 'Score record not found.' });
      return;
    }
    if (!(await verifySectionSubjectAccess(existing.SectionID, existing.SubjectID, teacher.id, res))) {
      return;
    }

    if (!reason || reason.trim().length < 3) {
      res.status(400).json({
        error: 'A valid reason (at least 3 characters) is required to edit a grade.',
      });
      return;
    }
    const numericScore = Number(score);
    if (score === undefined || Number.isNaN(numericScore) || numericScore < 0) {
      res.status(400).json({ error: 'Valid non-negative score is required.' });
      return;
    }
    if (numericScore > Number(existing.MaxScore)) {
      res.status(400).json({
        error: `Score cannot exceed the assessment max score of ${existing.MaxScore}.`,
      });
      return;
    }

    await db.execute('UPDATE "StudentScore" SET "Score" = ?, "Remarks" = ? WHERE "ScoreID" = ?', [
      numericScore,
      remarks?.trim() || null,
      scoreId,
    ]);

    await recordLog({
      teacherId: teacher.id,
      reason: reason.trim(),
      actionType: 'EDIT',
      affectedTable: 'StudentScore',
      affectedRecordId: scoreId,
      status: 'Pending',
    });

    res.json(await db.queryOne('SELECT * FROM "StudentScore" WHERE "ScoreID" = ?', [scoreId]));
  })
);

apiRouter.delete(
  '/scores/:id',
  requireTeacher,
  asyncRoute(async (req, res) => {
    const teacher = req.authUser!;
    const scoreId = Number(req.params.id);

    const existing = await db.queryOne<{
      ScoreID: number;
      SectionID: number;
      SubjectID: number;
    }>(
      `SELECT sc."ScoreID", st."SectionID", a."SubjectID"
       FROM "StudentScore" sc
       JOIN "Student" st ON st."StudentID" = sc."StudentID"
       JOIN "Assessment" a ON a."AssessmentID" = sc."AssessmentID"
       WHERE sc."ScoreID" = ?`,
      [scoreId]
    );
    if (!existing) {
      res.status(404).json({ error: 'Score record not found.' });
      return;
    }
    if (!(await verifySectionSubjectAccess(existing.SectionID, existing.SubjectID, teacher.id, res))) {
      return;
    }

    const reason = (req.body?.reason as string | undefined) || (req.query.reason as string | undefined);
    if (!reason || reason.trim().length < 3) {
      res.status(400).json({
        error: 'A valid reason (at least 3 characters) is required to delete a grade.',
      });
      return;
    }

    await db.execute('DELETE FROM "StudentScore" WHERE "ScoreID" = ?', [scoreId]);

    await recordLog({
      teacherId: teacher.id,
      reason: reason.trim(),
      actionType: 'DELETE',
      affectedTable: 'StudentScore',
      affectedRecordId: scoreId,
      status: 'Pending',
    });

    res.json({ ok: true });
  })
);

apiRouter.get(
  '/attendance',
  requireAuth,
  asyncRoute(async (req, res) => {
    const user = req.authUser!;
    const { sectionId, subjectId, date } = req.query as {
      sectionId?: string;
      subjectId?: string;
      date?: string;
    };

    if (!sectionId || !subjectId) {
      res.status(400).json({ error: 'sectionId and subjectId are required.' });
      return;
    }
    if (user.role === 'teacher') {
      if (!(await verifySectionSubjectAccess(Number(sectionId), Number(subjectId), user.id, res))) {
        return;
      }
    } else if (!(await verifySectionAccess(Number(sectionId), user, res))) {
      return;
    }

    const targetDate = date || new Date().toISOString().slice(0, 10);
    const rows = await db.query(
      `SELECT
        att."AttendanceID",
        st."StudentID",
        CAST(? AS INTEGER) AS "SubjectID",
        CAST(? AS TEXT) AS "Date",
        COALESCE(att."Status", 'Present') AS "Status",
        st."Name" AS "StudentName"
      FROM "Student" st
      LEFT JOIN "Attendance" att
        ON att."StudentID" = st."StudentID"
        AND att."SubjectID" = ?
        AND att."Date" = ?
      WHERE st."SectionID" = ? AND st."Status" = 'Active'
      ORDER BY st."Name" ASC`,
      [Number(subjectId), targetDate, Number(subjectId), targetDate, Number(sectionId)]
    );
    res.json(rows);
  })
);

apiRouter.post(
  '/attendance',
  requireTeacher,
  asyncRoute(async (req, res) => {
    const teacher = req.authUser!;
    const { sectionId, subjectId, date, records } = req.body as {
      sectionId?: number;
      subjectId?: number;
      date?: string;
      records?: Array<{ studentId: number; status: 'Present' | 'Absent' | 'Late' | 'Excused' }>;
    };

    if (!sectionId || !subjectId || !date || !Array.isArray(records)) {
      res.status(400).json({ error: 'sectionId, subjectId, date, and records are required.' });
      return;
    }
    if (!(await verifySectionSubjectAccess(Number(sectionId), Number(subjectId), teacher.id, res))) {
      return;
    }

    for (const r of records) {
      if (!['Present', 'Absent', 'Late', 'Excused'].includes(r.status)) continue;
      const studentInSec = await db.queryOne<{ StudentID: number }>(
        `SELECT "StudentID" FROM "Student" WHERE "StudentID" = ? AND "SectionID" = ? AND "Status" = 'Active'`,
        [Number(r.studentId), Number(sectionId)]
      );
      if (!studentInSec) continue;

      const existing = await db.queryOne<{ AttendanceID: number }>(
        'SELECT "AttendanceID" FROM "Attendance" WHERE "StudentID" = ? AND "SubjectID" = ? AND "Date" = ?',
        [Number(r.studentId), Number(subjectId), date]
      );
      if (existing) {
        await db.execute('UPDATE "Attendance" SET "Status" = ? WHERE "AttendanceID" = ?', [
          r.status,
          existing.AttendanceID,
        ]);
      } else {
        await db.execute(
          'INSERT INTO "Attendance" ("StudentID", "SubjectID", "Date", "Status") VALUES (?, ?, ?, ?)',
          [Number(r.studentId), Number(subjectId), date, r.status]
        );
      }
    }
    await recordLog({
      teacherId: teacher.id,
      reason: `Saved attendance (${records.length} students) for Subject #${subjectId} on ${date}`,
      actionType: 'EDIT',
      affectedTable: 'Attendance',
      affectedRecordId: Number(sectionId),
      status: 'Logged',
    });

    res.json({ ok: true, count: records.length });
  })
);

// ==================== LOGS, ADMIN REVIEW (LAYER 4) & MAINTENANCE ====================

apiRouter.get(
  '/logs',
  requireAuth,
  asyncRoute(async (req, res) => {
    const user = req.authUser!;
    const { status, actionType, affectedTable, search, sortBy, sortDir } = req.query as Record<
      string,
      string | undefined
    >;

    const conditions: string[] = ['1=1'];
    const args: Array<string | number> = [];

    if (user.role === 'teacher') {
      conditions.push('l."TeacherID" = ?');
      args.push(user.id);
    }
    if (status && status !== 'all') {
      conditions.push('l."Status" = ?');
      args.push(status);
    }
    if (actionType && actionType !== 'all') {
      conditions.push('l."ActionType" = ?');
      args.push(actionType);
    }
    if (affectedTable && affectedTable !== 'all') {
      conditions.push('l."AffectedTable" = ?');
      args.push(affectedTable);
    }
    if (search?.trim()) {
      const q = `%${search.trim().toLowerCase()}%`;
      conditions.push(
        `(lower(l."Reason") LIKE ? OR lower(l."AffectedTable") LIKE ? OR lower(COALESCE(t."Name", '')) LIKE ?)`
      );
      args.push(q, q, q);
    }

    const sortMap: Record<string, string> = {
      Timestamp: 'l."Timestamp"',
      Status: 'l."Status"',
      ActionType: 'l."ActionType"',
      AffectedTable: 'l."AffectedTable"',
      LogID: 'l."LogID"',
    };
    const orderCol = sortMap[sortBy || 'Timestamp'] || 'l."Timestamp"';
    const dir = sortDir === 'asc' ? 'ASC' : 'DESC';

    const sql = `
      SELECT
        l.*,
        t."Name" AS "TeacherName",
        a."Name" AS "AdminName"
      FROM "Log" l
      LEFT JOIN "Teacher" t ON t."TeacherID" = l."TeacherID"
      LEFT JOIN "Admin" a ON a."AdminID" = l."AdminID"
      WHERE ${conditions.join(' AND ')}
      ORDER BY ${orderCol} ${dir}, l."LogID" ${dir}
    `;
    res.json(await db.query(sql, args));
  })
);

apiRouter.post(
  '/logs/:id/review',
  requireAdmin,
  asyncRoute(async (req, res) => {
    const admin = req.authUser!;
    const logId = Number(req.params.id);
    const { decision } = req.body as { decision?: 'Approved' | 'Rejected' };

    if (decision !== 'Approved' && decision !== 'Rejected') {
      res.status(400).json({ error: "Decision must be 'Approved' or 'Rejected'." });
      return;
    }

    const log = await db.queryOne<{
      LogID: number;
      ActionType: string;
      AffectedTable: string;
      AffectedRecordID: number;
      Status: string;
    }>('SELECT * FROM "Log" WHERE "LogID" = ?', [logId]);

    if (!log) {
      res.status(404).json({ error: 'Log entry not found.' });
      return;
    }
    if (log.Status !== 'Pending') {
      res.status(400).json({ error: 'Only Pending log entries can be reviewed.' });
      return;
    }

    if (decision === 'Approved' && log.ActionType === 'DELETE' && log.AffectedTable === 'Student') {
      await db.execute(`UPDATE "Student" SET "Status" = 'Deleted' WHERE "StudentID" = ?`, [
        log.AffectedRecordID,
      ]);
    } else if (decision === 'Rejected') {
      if (log.ActionType === 'DELETE' && log.AffectedTable === 'Student') {
        await db.execute(`UPDATE "Student" SET "Status" = 'Active' WHERE "StudentID" = ?`, [
          log.AffectedRecordID,
        ]);
      } else if (log.ActionType === 'ADD' && log.AffectedTable === 'Student') {
        await db.execute(`UPDATE "Student" SET "Status" = 'Archived' WHERE "StudentID" = ?`, [
          log.AffectedRecordID,
        ]);
      }
    }

    await db.execute('UPDATE "Log" SET "AdminID" = ?, "Status" = ? WHERE "LogID" = ?', [
      admin.id,
      decision,
      logId,
    ]);

    const updated = await db.queryOne(
      `SELECT l.*, t."Name" AS "TeacherName", a."Name" AS "AdminName"
       FROM "Log" l
       LEFT JOIN "Teacher" t ON t."TeacherID" = l."TeacherID"
       LEFT JOIN "Admin" a ON a."AdminID" = l."AdminID"
       WHERE l."LogID" = ?`,
      [logId]
    );
    res.json(updated);
  })
);

apiRouter.get(
  '/logs/maintenance',
  requireAdmin,
  asyncRoute(async (_req, res) => {
    const totalLogs = (await db.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM "Log"'))?.c ?? 0;
    const pendingCount =
      (
        await db.queryOne<{ c: number }>(
          `SELECT COUNT(*) AS c FROM "Log" WHERE "Status" = 'Pending'`
        )
      )?.c ?? 0;
    const resolvedCount =
      (
        await db.queryOne<{ c: number }>(
          `SELECT COUNT(*) AS c FROM "Log" WHERE "Status" IN ('Approved', 'Rejected')`
        )
      )?.c ?? 0;
    const systemEventCount =
      (
        await db.queryOne<{ c: number }>(
          `SELECT COUNT(*) AS c FROM "Log" WHERE "Status" = 'Logged'`
        )
      )?.c ?? 0;

    res.json({
      totalLogs,
      pendingCount,
      resolvedCount,
      systemEventCount,
      maxThreshold: logMaxThreshold,
      needsMaintenance: totalLogs >= logMaxThreshold,
    });
  })
);

apiRouter.post(
  '/logs/maintenance',
  requireAdmin,
  asyncRoute(async (req, res) => {
    const admin = req.authUser!;
    const { action, maxThreshold, keepCount } = req.body as {
      action?: 'update_settings' | 'prune_resolved' | 'prune_system_events';
      maxThreshold?: number;
      keepCount?: number;
    };

    if (maxThreshold !== undefined) {
      logMaxThreshold = Math.max(10, Math.min(5000, Number(maxThreshold)));
    }

    let deletedCount = 0;
    if (action === 'prune_system_events') {
      const result = await db.execute(`DELETE FROM "Log" WHERE "Status" = 'Logged'`);
      deletedCount = result.affectedRows;
    } else if (action === 'prune_resolved') {
      const keep = Math.max(0, Number(keepCount ?? 10));
      const nonPending = await db.query<{ LogID: number }>(
        `SELECT "LogID" FROM "Log" WHERE "Status" != 'Pending' ORDER BY "Timestamp" DESC, "LogID" DESC`
      );
      const idsToDelete = nonPending.slice(keep).map((r) => r.LogID);
      if (idsToDelete.length > 0) {
        const placeholders = idsToDelete.map(() => '?').join(',');
        const result = await db.execute(
          `DELETE FROM "Log" WHERE "LogID" IN (${placeholders})`,
          idsToDelete
        );
        deletedCount = result.affectedRows;
      }
    }

    if (action === 'prune_resolved' || action === 'prune_system_events') {
      await recordLog({
        adminId: admin.id,
        reason: `Cleaned ${deletedCount} non-pending log entries`,
        actionType: 'CLEANUP',
        affectedTable: 'Log',
        affectedRecordId: 0,
        status: 'Logged',
      });
    }

    res.json({ ok: true, deletedCount });
  })
);

// ==================== ADMIN DIRECT DATABASE CONTROL ====================

interface DbColumnDef {
  name: string;
  type: 'number' | 'string' | 'date';
  required?: boolean;
  auto?: boolean;
  secret?: boolean;
}

const DB_TABLE_META: Record<
  SchemaTableName,
  {
    primaryKeys: string[];
    columns: DbColumnDef[];
  }
> = {
  Course: {
    primaryKeys: ['CourseID'],
    columns: [
      { name: 'CourseID', type: 'number', auto: true },
      { name: 'CourseName', type: 'string', required: true },
    ],
  },
  Subject: {
    primaryKeys: ['SubjectID'],
    columns: [
      { name: 'SubjectID', type: 'number', auto: true },
      { name: 'SubjectName', type: 'string', required: true },
    ],
  },
  CourseSubject: {
    primaryKeys: ['CourseID', 'SubjectID'],
    columns: [
      { name: 'CourseID', type: 'number', required: true },
      { name: 'SubjectID', type: 'number', required: true },
    ],
  },
  Teacher: {
    primaryKeys: ['TeacherID'],
    columns: [
      { name: 'TeacherID', type: 'number', auto: true },
      { name: 'Name', type: 'string', required: true },
      { name: 'Email', type: 'string', required: true },
      { name: 'Password', type: 'string', required: true, secret: true },
    ],
  },
  Admin: {
    primaryKeys: ['AdminID'],
    columns: [
      { name: 'AdminID', type: 'number', auto: true },
      { name: 'Name', type: 'string', required: true },
      { name: 'Email', type: 'string', required: true },
      { name: 'Password', type: 'string', required: true, secret: true },
    ],
  },
  Section: {
    primaryKeys: ['SectionID'],
    columns: [
      { name: 'SectionID', type: 'number', auto: true },
      { name: 'CourseID', type: 'number', required: true },
      { name: 'SectionName', type: 'string', required: true },
    ],
  },
  SectionSubject: {
    primaryKeys: ['SectionSubjectID'],
    columns: [
      { name: 'SectionSubjectID', type: 'number', auto: true },
      { name: 'SectionID', type: 'number', required: true },
      { name: 'SubjectID', type: 'number', required: true },
      { name: 'TeacherID', type: 'number', required: true },
    ],
  },
  Student: {
    primaryKeys: ['StudentID'],
    columns: [
      { name: 'StudentID', type: 'number', auto: true },
      { name: 'SectionID', type: 'number', required: true },
      { name: 'Name', type: 'string', required: true },
      { name: 'Email', type: 'string' },
      { name: 'Status', type: 'string' },
    ],
  },
  Assessment: {
    primaryKeys: ['AssessmentID'],
    columns: [
      { name: 'AssessmentID', type: 'number', auto: true },
      { name: 'SubjectID', type: 'number', required: true },
      { name: 'Title', type: 'string', required: true },
      { name: 'MaxScore', type: 'number', required: true },
      { name: 'AssessmentType', type: 'string', required: true },
    ],
  },
  StudentScore: {
    primaryKeys: ['ScoreID'],
    columns: [
      { name: 'ScoreID', type: 'number', auto: true },
      { name: 'AssessmentID', type: 'number', required: true },
      { name: 'StudentID', type: 'number', required: true },
      { name: 'Score', type: 'number', required: true },
      { name: 'Remarks', type: 'string' },
    ],
  },
  Attendance: {
    primaryKeys: ['AttendanceID'],
    columns: [
      { name: 'AttendanceID', type: 'number', auto: true },
      { name: 'StudentID', type: 'number', required: true },
      { name: 'SubjectID', type: 'number', required: true },
      { name: 'Date', type: 'date', required: true },
      { name: 'Status', type: 'string', required: true },
    ],
  },
  Log: {
    primaryKeys: ['LogID'],
    columns: [
      { name: 'LogID', type: 'number', auto: true },
      { name: 'TeacherID', type: 'number' },
      { name: 'AdminID', type: 'number' },
      { name: 'Reason', type: 'string', required: true },
      { name: 'ActionType', type: 'string', required: true },
      { name: 'AffectedTable', type: 'string', required: true },
      { name: 'AffectedRecordID', type: 'number', required: true },
      { name: 'Timestamp', type: 'string' },
      { name: 'Status', type: 'string' },
    ],
  },
};

function resolveSchemaTable(name: string): SchemaTableName | null {
  return (SCHEMA_TABLES as readonly string[]).includes(name) ? (name as SchemaTableName) : null;
}

function maskSecretColumns(rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return rows.map((row) => {
    if (!('Password' in row)) return row;
    return { ...row, Password: '••••••••' };
  });
}

function coerceDbValue(col: DbColumnDef, raw: unknown): unknown {
  if (raw === undefined || raw === null || raw === '') {
    return null;
  }
  if (col.type === 'number') {
    const num = Number(raw);
    return Number.isNaN(num) ? null : num;
  }
  return String(raw);
}

apiRouter.get(
  '/admin/db/overview',
  requireAdmin,
  asyncRoute(async (_req, res) => {
    const tables: Array<{
      name: SchemaTableName;
      rowCount: number;
      primaryKeys: string[];
      columns: DbColumnDef[];
    }> = [];

    for (const tableName of SCHEMA_TABLES) {
      const row = await db.queryOne<{ c: number }>(`SELECT COUNT(*) AS c FROM "${tableName}"`);
      tables.push({
        name: tableName,
        rowCount: Number(row?.c ?? 0),
        primaryKeys: DB_TABLE_META[tableName].primaryKeys,
        columns: DB_TABLE_META[tableName].columns,
      });
    }

    const recentChanges = await db.query(
      `SELECT l.*, t."Name" AS "TeacherName", a."Name" AS "AdminName"
       FROM "Log" l
       LEFT JOIN "Teacher" t ON t."TeacherID" = l."TeacherID"
       LEFT JOIN "Admin" a ON a."AdminID" = l."AdminID"
       ORDER BY l."LogID" DESC
       LIMIT 25`
    );

    res.json({
      driver: getDbDriver(),
      target: getDbConnectionSummary(),
      tables,
      recentChanges,
    });
  })
);

apiRouter.get(
  '/admin/db/table/:tableName',
  requireAdmin,
  asyncRoute(async (req, res) => {
    const table = resolveSchemaTable(req.params.tableName);
    if (!table) {
      res.status(404).json({ error: 'Unknown schema table.' });
      return;
    }
    const meta = DB_TABLE_META[table];
    const orderCol = meta.primaryKeys[0];
    const rows = await db.query<Record<string, unknown>>(
      `SELECT * FROM "${table}" ORDER BY "${orderCol}" DESC LIMIT 200`
    );
    res.json({
      table,
      primaryKeys: meta.primaryKeys,
      columns: meta.columns,
      rows: maskSecretColumns(rows),
    });
  })
);

apiRouter.post(
  '/admin/db/table/:tableName/row',
  requireAdmin,
  asyncRoute(async (req, res) => {
    const admin = req.authUser!;
    const table = resolveSchemaTable(req.params.tableName);
    if (!table) {
      res.status(404).json({ error: 'Unknown schema table.' });
      return;
    }
    const meta = DB_TABLE_META[table];
    const body = (req.body || {}) as Record<string, unknown>;

    const insertCols: string[] = [];
    const insertVals: unknown[] = [];

    for (const col of meta.columns) {
      if (col.auto) continue;
      let val = coerceDbValue(col, body[col.name]);
      if (col.required && (val === null || val === '')) {
        res.status(400).json({ error: `Column ${col.name} is required.` });
        return;
      }
      if (col.secret && typeof val === 'string') {
        val = hashPassword(val);
      }
      if (val !== null || col.required) {
        insertCols.push(col.name);
        insertVals.push(val);
      }
    }

    if (insertCols.length === 0) {
      res.status(400).json({ error: 'At least one column value is required.' });
      return;
    }

    const quotedCols = insertCols.map((c) => `"${c}"`).join(', ');
    const placeholders = insertCols.map(() => '?').join(', ');
    const info = await db.execute(
      `INSERT INTO "${table}" (${quotedCols}) VALUES (${placeholders})`,
      insertVals
    );

    const recordId = info.insertId || Number(body[meta.primaryKeys[0]] || 0);
    await recordLog({
      adminId: admin.id,
      reason: `Direct DB insert into ${table}`,
      actionType: 'ADD',
      affectedTable: table,
      affectedRecordId: recordId,
      status: 'Approved',
    });

    res.status(201).json({ ok: true, insertId: recordId });
  })
);

apiRouter.put(
  '/admin/db/table/:tableName/row',
  requireAdmin,
  asyncRoute(async (req, res) => {
    const admin = req.authUser!;
    const table = resolveSchemaTable(req.params.tableName);
    if (!table) {
      res.status(404).json({ error: 'Unknown schema table.' });
      return;
    }
    const meta = DB_TABLE_META[table];
    const body = (req.body || {}) as Record<string, unknown>;

    const whereClauses: string[] = [];
    const whereVals: unknown[] = [];
    for (const pk of meta.primaryKeys) {
      if (body[pk] === undefined || body[pk] === null || body[pk] === '') {
        res.status(400).json({ error: `Primary key ${pk} is required.` });
        return;
      }
      whereClauses.push(`"${pk}" = ?`);
      whereVals.push(Number(body[pk]));
    }

    const setClauses: string[] = [];
    const setVals: unknown[] = [];
    for (const col of meta.columns) {
      if (meta.primaryKeys.includes(col.name)) continue;
      if (!(col.name in body)) continue;
      const raw = body[col.name];
      if (col.secret && (raw === '••••••••' || raw === '' || raw === null)) {
        continue;
      }
      let val = coerceDbValue(col, raw);
      if (col.secret && typeof val === 'string') {
        val = hashPassword(val);
      }
      setClauses.push(`"${col.name}" = ?`);
      setVals.push(val);
    }

    if (setClauses.length === 0) {
      res.status(400).json({ error: 'No updatable columns provided.' });
      return;
    }

    const result = await db.execute(
      `UPDATE "${table}" SET ${setClauses.join(', ')} WHERE ${whereClauses.join(' AND ')}`,
      [...setVals, ...whereVals]
    );

    await recordLog({
      adminId: admin.id,
      reason: `Direct DB update on ${table}`,
      actionType: 'EDIT',
      affectedTable: table,
      affectedRecordId: Number(whereVals[0] || 0),
      status: 'Approved',
    });

    res.json({ ok: true, affectedRows: result.affectedRows });
  })
);

apiRouter.delete(
  '/admin/db/table/:tableName/row',
  requireAdmin,
  asyncRoute(async (req, res) => {
    const admin = req.authUser!;
    const table = resolveSchemaTable(req.params.tableName);
    if (!table) {
      res.status(404).json({ error: 'Unknown schema table.' });
      return;
    }
    const meta = DB_TABLE_META[table];
    const body = (req.body || {}) as Record<string, unknown>;

    const whereClauses: string[] = [];
    const whereVals: unknown[] = [];
    for (const pk of meta.primaryKeys) {
      if (body[pk] === undefined || body[pk] === null || body[pk] === '') {
        res.status(400).json({ error: `Primary key ${pk} is required.` });
        return;
      }
      whereClauses.push(`"${pk}" = ?`);
      whereVals.push(Number(body[pk]));
    }

    const result = await db.execute(
      `DELETE FROM "${table}" WHERE ${whereClauses.join(' AND ')}`,
      whereVals
    );

    if (table !== 'Log') {
      await recordLog({
        adminId: admin.id,
        reason: `Direct DB delete from ${table}`,
        actionType: 'DELETE',
        affectedTable: table,
        affectedRecordId: Number(whereVals[0] || 0),
        status: 'Approved',
      });
    }

    res.json({ ok: true, affectedRows: result.affectedRows });
  })
);

apiRouter.post(
  '/admin/db/query',
  requireAdmin,
  asyncRoute(async (req, res) => {
    const admin = req.authUser!;
    const { sql } = req.body as { sql?: string };
    const trimmed = (sql || '').trim().replace(/;+\s*$/, '');
    if (!trimmed) {
      res.status(400).json({ error: 'SQL statement cannot be empty.' });
      return;
    }
    if (trimmed.includes(';')) {
      res.status(400).json({ error: 'Only one SQL statement can be executed at a time.' });
      return;
    }

    const firstWord = trimmed.split(/\s+/)[0].toUpperCase();
    const isReadQuery = ['SELECT', 'WITH', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN', 'PRAGMA'].includes(
      firstWord
    );

    if (isReadQuery) {
      const rawRows = await db.query<Record<string, unknown>>(trimmed);
      const rows = maskSecretColumns(rawRows);
      const columns = rows.length > 0 ? Object.keys(rows[0]) : [];
      res.json({ kind: 'rows', columns, rows, rowCount: rows.length });
      return;
    }

    const result = await db.execute(trimmed);
    const actionType: 'ADD' | 'EDIT' | 'DELETE' | 'CLEANUP' =
      firstWord === 'INSERT'
        ? 'ADD'
        : firstWord === 'DELETE'
        ? 'DELETE'
        : firstWord === 'TRUNCATE' || firstWord === 'DROP'
        ? 'CLEANUP'
        : 'EDIT';

    await recordLog({
      adminId: admin.id,
      reason: `Direct SQL (${firstWord}): ${trimmed.slice(0, 200)}`,
      actionType,
      affectedTable: 'DirectSQL',
      affectedRecordId: result.insertId || 0,
      status: 'Approved',
    });

    res.json({
      kind: 'mutation',
      affectedRows: result.affectedRows,
      insertId: result.insertId,
    });
  })
);

apiRouter.post(
  '/admin/db/clear',
  asyncRoute(async (req, res) => {
    const caller = extractAuthUser(req);
    const setupSecret = process.env.SESSION_SECRET?.trim();
    const headerSecret = typeof req.headers['x-setup-secret'] === 'string'
      ? req.headers['x-setup-secret'].trim()
      : '';
    const hasSetupSecret = Boolean(setupSecret && headerSecret && headerSecret === setupSecret);
    const adminCountRow = await db.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM "Admin"');
    const hasNoAdmins = Number(adminCountRow?.c ?? 0) === 0;

    if (caller?.role === 'teacher' && !hasSetupSecret && !hasNoAdmins) {
      res.status(403).json({ error: 'Administrator access required.' });
      return;
    }
    if (caller?.role !== 'admin' && !hasSetupSecret && !hasNoAdmins) {
      res.status(401).json({
        error:
          'Authentication required. Provide an Admin Bearer token or x-setup-secret matching SESSION_SECRET.',
      });
      return;
    }

    const { mode, includeAdmins } = (req.body || {}) as {
      mode?: 'academic' | 'reseed';
      includeAdmins?: boolean;
    };
    const clearMode = mode === 'reseed' ? 'reseed' : 'academic';
    const clearAdmins =
      Boolean(includeAdmins) || (clearMode === 'reseed' && (hasSetupSecret || hasNoAdmins));

    // Reverse topological order to respect all foreign key constraints
    const tablesToClear: SchemaTableName[] = [
      'Log',
      'Attendance',
      'StudentScore',
      'Assessment',
      'Student',
      'SectionSubject',
      'Section',
      'CourseSubject',
      'Subject',
      'Course',
      'Teacher',
      ...(clearAdmins ? (['Admin'] as SchemaTableName[]) : []),
    ];

    for (const tbl of tablesToClear) {
      await db.execute(`DELETE FROM "${tbl}"`);
    }

    if (getDbDriver() === 'sqlite') {
      if (clearAdmins) {
        await db.execute('DELETE FROM sqlite_sequence');
      } else {
        await db.execute(`DELETE FROM sqlite_sequence WHERE name != 'Admin'`);
      }
    } else {
      await resetPostgresSequences(tablesToClear);
    }

    if (clearMode === 'reseed') {
      await seedIfEmpty();
      const firstAdmin = await db.queryOne<{ AdminID: number }>(
        'SELECT "AdminID" FROM "Admin" ORDER BY "AdminID" ASC LIMIT 1'
      );
      await recordLog({
        adminId: caller?.role === 'admin' && !clearAdmins ? caller.id : firstAdmin?.AdminID ?? null,
        reason: 'Reset database & re-seeded default dataset',
        actionType: 'CLEANUP',
        affectedTable: 'Database',
        affectedRecordId: 0,
        status: 'Logged',
      });
      res.json({
        ok: true,
        mode: 'reseed',
        seededAccounts: {
          admin: 'rafael.lim@sample.ph / admin123',
          teacher: 'maria.reyes@sample.ph / teacher123',
        },
      });
      return;
    }

    await recordLog({
      adminId: caller?.role === 'admin' && !clearAdmins ? caller.id : null,
      reason: clearAdmins
        ? 'Cleared all database tables including Admin accounts'
        : 'Cleared all academic & faculty data (Admin accounts preserved)',
      actionType: 'CLEANUP',
      affectedTable: 'Database',
      affectedRecordId: 0,
      status: 'Logged',
    });

    res.json({ ok: true, mode: 'academic' });
  })
);
