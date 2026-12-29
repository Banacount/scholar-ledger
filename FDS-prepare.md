### 1. Authentication & Role Lookup
Checks login credentials against the Admin or Teacher table before issuing a
signed token:
```sql
SELECT "AdminID", "Name", "Email", "Password" FROM "Admin" WHERE lower("Email") = ?;
SELECT "TeacherID", "Name", "Email", "Password" FROM "Teacher" WHERE lower("Email") = ?;
```

### 2. Access Control (Teacher → Subject → Section Check)
Before a teacher can grade, edit, or mark attendance, the backend verifies
ownership via SectionSubject:
```sql
SELECT "SectionSubjectID"
FROM "SectionSubject"
WHERE "SectionID" = ? AND "SubjectID" = ? AND "TeacherID" = ?
LIMIT 1;
```

### 3. Teacher → Subject → Course Assignment
When an Admin assigns a subject to a teacher, the backend finds every section
of every course taking that subject and syncs SectionSubject:
```sql
-- Find all sections belonging to courses mapped to this subject
SELECT DISTINCT s."SectionID"
FROM "Section" s
JOIN "CourseSubject" cs ON cs."CourseID" = s."CourseID"
WHERE cs."SubjectID" = ?;

-- Assign the teacher to that subject across those sections
DELETE FROM "SectionSubject" WHERE "SubjectID" = ?;
INSERT INTO "SectionSubject" ("SectionID", "SubjectID", "TeacherID") VALUES (?, ?, ?);
```

### 4. Student Enrollment & Soft Archive (Admin Only)
Instead of hard-deleting students (which would destroy grade history), deleting
sets Status = 'Archived':
```sql
-- Create student
INSERT INTO "Student" ("SectionID", "Name", "Email", "Status") VALUES (?, ?, ?, 'Active');

-- Update / transfer / restore student
UPDATE "Student" SET "Name" = ?, "Email" = ?, "SectionID" = ?, "Status" = ? WHERE "StudentID" = ?;

-- Soft archive (preserves scores & attendance)
UPDATE "Student" SET "Status" = 'Archived' WHERE "StudentID" = ?;
```

### 5. Grade Averages & Report Card Data
Scores and attendance are queried separately (to avoid JOIN
multiplication/inflation), then combined in TypeScript using the 60% passing
scale (>= 60% = Passed, 3.00 to 1.00):
```sql
-- Fetch scores (scoped to teacher's assigned subjects when logged in as a teacher)
SELECT sc."StudentID", a."SubjectID", sc."Score", a."MaxScore"
FROM "StudentScore" sc
JOIN "Assessment" a ON a."AssessmentID" = sc."AssessmentID"
JOIN "Student" st ON st."StudentID" = sc."StudentID"
JOIN "SectionSubject" ss ON ss."SectionID" = st."SectionID"
  AND ss."SubjectID" = a."SubjectID"
  AND ss."TeacherID" = ?;

-- Fetch attendance separately for accurate attendance rate
SELECT att."StudentID", att."Status"
FROM "Attendance" att
JOIN "Student" st ON st."StudentID" = att."StudentID"
JOIN "SectionSubject" ss ON ss."SectionID" = st."SectionID"
  AND ss."SubjectID" = att."SubjectID"
  AND ss."TeacherID" = ?;
```

### 6. Grading & Attendance Writes (Teacher Only)
Scores are validated (0 ≤ Score ≤ MaxScore) before insert/update; attendance
updates existing rows or inserts new ones per (StudentID, SubjectID, Date):
```sql
-- Record or update student score
INSERT INTO "StudentScore" ("AssessmentID", "StudentID", "Score", "Remarks") VALUES (?, ?, ?, ?);
UPDATE "StudentScore" SET "Score" = ?, "Remarks" = ? WHERE "ScoreID" = ?;
DELETE FROM "StudentScore" WHERE "ScoreID" = ?;

-- Daily attendance upsert
UPDATE "Attendance" SET "Status" = ? WHERE "AttendanceID" = ?;
INSERT INTO "Attendance" ("StudentID", "SubjectID", "Date", "Status") VALUES (?, ?, ?, ?);
```

### 7. Audit Trail & Admin Review Queue
Every sensitive action records a Log entry; Admins approve or reject Pending
entries:
```sql
INSERT INTO "Log" ("TeacherID", "AdminID", "Reason", "ActionType", "AffectedTable", "AffectedRecordID", "Timestamp", "Status")
VALUES (?, ?, ?, ?, ?, ?, ?, ?);

UPDATE "Log" SET "AdminID" = ?, "Status" = ? WHERE "LogID" = ?;
```

### 8. Key Presentation Takeaway

You can highlight three design decisions:

* Normalized 12-table schema with junction tables (CourseSubject, SectionSubject)
  linking Courses ↔ Subjects ↔ Teachers ↔ Sections.

* Separate score & attendance queries prevent double-counting rows when computing
  averages and attendance rates.

* Parameterized queries + soft deletes + audit logs keep records safe,
  traceable, and consistent across both PostgreSQL (Neon) and SQLite.
