export type UserRole = 'teacher' | 'admin';

export interface AuthUser {
  id: number;
  role: UserRole;
  name: string;
  email: string;
}

export interface Course {
  CourseID: number;
  CourseName: string;
}

export interface Subject {
  SubjectID: number;
  SubjectName: string;
}

export interface CourseSubject {
  CourseID: number;
  SubjectID: number;
  CourseName?: string;
  SubjectName?: string;
}

export interface TeacherProfile {
  TeacherID: number;
  Name: string;
  Email: string;
  section_count?: number;
  student_count?: number;
}

export interface TeacherManagedSubject {
  SubjectID: number;
  SubjectName: string;
  courses: Array<{ CourseID: number; CourseName: string }>;
  sections: Array<{ SectionID: number; SectionName: string; CourseName: string; student_count: number }>;
  studentCount: number;
}

export interface TeacherSubjectsRow {
  TeacherID: number;
  Name: string;
  Email: string;
  subjects: TeacherManagedSubject[];
  courseCount: number;
  sectionCount: number;
  studentCount: number;
}

export interface Section {
  SectionID: number;
  CourseID: number;
  SectionName: string;
  CourseName?: string;
  teacher_names?: string;
  student_count?: number;
  subject_count?: number;
}

export interface SectionSubject {
  SectionSubjectID: number;
  SectionID: number;
  SubjectID: number;
  TeacherID: number;
  SectionName?: string;
  SubjectName?: string;
  TeacherName?: string;
  CourseName?: string;
}

export type AcademicStanding = 'Passed' | 'At Risk' | 'No Grades';

export interface Student {
  StudentID: number;
  SectionID: number;
  Name: string;
  Email: string | null;
  Status: string;
  SectionName?: string;
  CourseName?: string;
  score_count?: number;
  subjects_graded?: number;
  avg_percentage?: number | null;
  equivalent_grade?: string | null;
  standing?: AcademicStanding;
  absences_count?: number;
  attendance_total?: number;
  attendance_rate?: number | null;
}

export interface SubjectGradeSummary {
  SubjectID: number;
  SubjectName: string;
  TeacherName: string | null;
  gradedCount: number;
  totalEarned: number;
  totalMax: number;
  averagePct: number | null;
  equivalentGrade: string | null;
  standing: AcademicStanding;
}

export interface StudentGradeSummaryRow {
  StudentID: number;
  Name: string;
  Email: string | null;
  SectionID: number;
  SectionName: string;
  CourseName: string;
  subjectsGraded: number;
  scoreCount: number;
  totalEarned: number;
  totalMax: number;
  avgPercentage: number | null;
  equivalentGrade: string | null;
  standing: AcademicStanding;
  attendanceTotal: number;
  attendanceRate: number | null;
  absencesCount: number;
}

export interface StudentReportResponse {
  student: {
    StudentID: number;
    Name: string;
    Email: string | null;
    Status: string;
    SectionID: number;
    SectionName: string;
    CourseName: string;
  };
  summary: {
    overallAverage: number | null;
    equivalentGrade: string | null;
    standing: AcademicStanding;
    subjectsGraded: number;
    totalAssessmentsGraded: number;
    attendanceRate: number | null;
    totalAttendanceSessions: number;
    presentCount: number;
    lateCount: number;
    excusedCount: number;
    absentCount: number;
  };
  subjectSummaries: SubjectGradeSummary[];
  scores: StudentScore[];
}

export type AssessmentType = 'Exam' | 'Quiz' | 'Assignment' | 'Project';

export interface Assessment {
  AssessmentID: number;
  SubjectID: number;
  Title: string;
  MaxScore: number;
  AssessmentType: string;
  SubjectName?: string;
  graded_count?: number;
}

export interface StudentScore {
  ScoreID: number;
  AssessmentID: number;
  StudentID: number;
  Score: number;
  Remarks: string | null;
  StudentName?: string;
  SectionID?: number;
  SectionName?: string;
  SubjectID?: number;
  SubjectName?: string;
  AssessmentTitle?: string;
  AssessmentType?: string;
  MaxScore?: number;
}

export type AttendanceStatus = 'Present' | 'Absent' | 'Late' | 'Excused';

export interface AttendanceRecord {
  AttendanceID: number | null;
  StudentID: number;
  SubjectID: number;
  Date: string;
  Status: AttendanceStatus;
  StudentName?: string;
  SectionName?: string;
  SubjectName?: string;
}

export type LogActionType = 'ADD' | 'EDIT' | 'DELETE' | 'LOGIN' | 'REGISTER' | 'CLEANUP';
export type LogStatus = 'Pending' | 'Approved' | 'Rejected' | 'Logged';

export interface AuditLog {
  LogID: number;
  TeacherID: number | null;
  AdminID: number | null;
  Reason: string;
  ActionType: LogActionType;
  AffectedTable: string;
  AffectedRecordID: number;
  Timestamp: string;
  Status: LogStatus;
  TeacherName?: string | null;
  AdminName?: string | null;
}

export interface DashboardSummary {
  role: UserRole;
  metrics: {
    sections: number;
    students: number;
    scores: number;
    pendingReviews: number;
    courses: number;
    subjects: number;
    teachers: number;
    totalLogs: number;
    logThreshold: number;
    avgGradePct: number | null;
    attendanceRate: number | null;
    atRiskStudents: number;
  };
  recentLogs: AuditLog[];
  sectionSummaries: Array<{
    SectionID: number;
    SectionName: string;
    CourseName: string;
    student_count: number;
    avg_grade_pct: number | null;
    attendance_rate: number | null;
    absences_count: number;
  }>;
}

export interface MaintenanceStatus {
  totalLogs: number;
  pendingCount: number;
  resolvedCount: number;
  systemEventCount: number;
  maxThreshold: number;
  needsMaintenance: boolean;
}

export interface DbColumnDef {
  name: string;
  type: 'number' | 'string' | 'date';
  required?: boolean;
  auto?: boolean;
  secret?: boolean;
}

export interface DbTableSummary {
  name: string;
  rowCount: number;
  primaryKeys: string[];
  columns: DbColumnDef[];
}

export interface DbOverviewResponse {
  driver: 'postgres' | 'sqlite';
  target: string;
  tables: DbTableSummary[];
  recentChanges: AuditLog[];
}

export interface DbTableRowsResponse {
  table: string;
  primaryKeys: string[];
  columns: DbColumnDef[];
  rows: Array<Record<string, unknown>>;
}

export type DbQueryResponse =
  | {
      kind: 'rows';
      columns: string[];
      rows: Array<Record<string, unknown>>;
      rowCount: number;
    }
  | {
      kind: 'mutation';
      affectedRows: number;
      insertId: number;
    };

