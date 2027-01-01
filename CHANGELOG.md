# ScholarLedger — Recent Changes

Summary of the major updates added to **ScholarLedger — Student Management System**.

## 1. Separated Admin / Registrar and Teacher Roles
- **Admin / Registrar** manages courses, subjects, curriculum mappings, teacher accounts (`POST /api/teachers`), class sections, student enrollment (enroll, edit, transfer, archive, restore), and audit reviews.
- **Admin is read-only in the Gradebook**—no grade-editing buttons appear in the UI, and all score, assessment, and attendance write endpoints return `403 Forbidden`.
- **Teachers** exclusively manage assessments (create, edit, and delete ungraded assessments), student scores (`0 ≤ score ≤ MaxScore`, with a mandatory reason of at least 3 characters for edits/deletes), and daily attendance strictly for their assigned subjects.

## 2. Teacher → Subject → Course Assignment Model
- Teachers are tied directly to **Subjects**, and each **Subject** connects to **Courses** via `CourseSubject`.
- Assigning or unassigning a subject (`GET`/`POST`/`DELETE /api/teacher-subjects`) automatically syncs `SectionSubject` across every section belonging to courses taking that subject.
- Newly created sections automatically inherit each course subject's currently assigned teacher instead of assigning an entire course to one teacher.
- `/sections` (also aliased at `/faculty` and `/my-subjects`) was redesigned into **Teachers & Subjects** (plus a **Class Sections** tab) for Admins, and **My Subjects** for Teachers.
- Sample faculty loads were split per subject (for example, **Maria Reyes** handles only *Programming* and *Data Structures* across `BSIT` and `BSCS`).

## 3. Student Grade Averages & Report Cards (60% Passing)
- Added a **Student Averages** tab in the Gradebook with CSV export.
- Scores and attendance are queried separately to avoid JOIN multiplication/inflation.
- Displays per-subject and overall equal-weight averages, equivalent grades (`1.00`–`5.00` aligned to a **60% passing grade**: `≥ 60%` = `Passed`, `< 60%` = `At Risk`, `No Grades`), and attendance rates.
- Added a clickable **Report Card** modal (`GET /api/students/:id/report`) and `GET /api/grade-summary`.
- Updated dashboard KPIs (`School/Class Avg Grade`, `Attendance Rate`, `At Risk (<60%)`) and fixed sample seed data (including replacing the invalid `47/20` score with `17/20`).

## 4. UI & Configuration Refinements
- The **Present** button in the Attendance Log now highlights in green (`emerald-600`) when selected, matching **Absent** (red) and **Late** (amber).
- The **Database Control** sidebar menu item is hidden from Admins for now (`SHOW_DATABASE_CONTROL_MENU = false` in `src/App.tsx`), while keeping the `/database` route, component, and API intact.
- Updated `README.md` (preserving the **Members** section) and `neon_postgres_setup.sql` to stay in sync with the new roles, 60% passing scale, subject-first assignments, and routes.

## 5. Database & Deployment Foundation
- Migrated from Aiven MySQL to **Neon PostgreSQL** (`pg` driver) with automatic local **SQLite** fallback (`data/sms.db`).
- Kept exact double-quoted PascalCase identifiers across all 12 tables and added `neon_postgres_setup.sql` for standalone setup.
