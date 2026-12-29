# ScholarLedger — Student Management System

A lightweight, full-stack **TypeScript** Student Management System built for **Teachers** and **Administrators**, featuring role-scoped academic records, mandatory reason logging for sensitive changes, an admin audit review queue, and a built-in Direct Database Control panel.

Designed to run locally out of the box with **SQLite fallback**, connect seamlessly to **Neon PostgreSQL**, and deploy cleanly to **Vercel**.

---

## Table of Contents

1. [Features](#features)
2. [Tech Stack & Project Structure](#tech-stack--project-structure)
3. [Quick Start (Run Locally)](#quick-start-run-locally)
4. [How the System Works](#how-the-system-works)
5. [Step-by-Step Tutorials](#step-by-step-tutorials)
   - [Tutorial 1: Admin / Registrar Workflow](#tutorial-1-admin--registrar-workflow)
   - [Tutorial 2: Teacher Workflow](#tutorial-2-teacher-workflow)
   - [Tutorial 3: Connect Your Neon PostgreSQL Database](#tutorial-3-connect-your-neon-postgresql-database)
   - [Tutorial 4: Reset & Re-seed via Bruno / API](#tutorial-4-reset--re-seed-via-bruno--api)
   - [Tutorial 5: Deploy to Vercel](#tutorial-5-deploy-to-vercel)
6. [Database Schema (12 Tables)](#database-schema-12-tables)
7. [Routes & API Reference](#routes--api-reference)

---

## Features

- **Role-Based School Responsibilities**
  - **Admin / Registrar** manages **Catalog** (courses, subjects, curriculum mappings, teacher accounts), **Teachers & Subjects** (assigning subjects directly to teachers, auto-synced across all courses and sections taking those subjects), **Class Sections**, **Student Enrollment** (enroll, edit, transfer, archive, restore), and **Audit Reviews**. In the Gradebook, Admins have **read-only oversight** and cannot create assessments, alter grades, or mark attendance through the UI or API.
  - **Teachers** manage **My Subjects** (read-only list of assigned subjects, connected courses, and enrolled students), and exclusively create/edit/delete **Assessments**, **Student Scores** (strictly bounded by `0 ≤ score ≤ MaxScore`), and **Daily Attendance** for their assigned subjects.
- **4-Layer Academic Management & Grade Averages**
  - **Catalog:** Courses, Subjects, Course-Subject mappings, and Teacher accounts.
  - **Teachers & Subjects / Sections:** Teachers are tied directly to Subjects, and Subjects tie to Courses; new sections automatically inherit each course subject's assigned teacher.
  - **Enrollment:** Enroll, transfer, sort, search, export CSV, soft-archive, and restore students.
  - **Grades & Reports:** View **Student Averages** (equal-weight mean of per-subject averages), equivalent grades (`1.00`–`5.00`, **60% passing**), academic standing (`Passed` / `At Risk` / `No Grades`), attendance rate, and individual **Report Cards** alongside raw scores, assessments, and daily attendance logs.
- **Accountability & Audit Trail**
  - Sensitive edits and deletions require a documented reason (minimum 3 characters).
  - Teacher grade edits/deletions are queued in `Log` as `Pending` for Admin review; Admin student archives preserve grade and attendance history so records can be restored cleanly.
- **Admin Database Control Panel (`/database`, menu hidden for now)**
  - Inspect all 12 tables, add/edit/delete rows directly, run single-statement SQL queries, view recent change logs, and clear or reset-and-reseed the database. *(The sidebar link is currently hidden via `SHOW_DATABASE_CONTROL_MENU = false` in `src/App.tsx`; the route and API remain active.)*
- **Zero-Config Local Mode + Neon PostgreSQL**
  - Uses Node's built-in SQLite (`data/sms.db`) automatically if `DATABASE_URL` (or `SERVICE_URI`) is not set, or connects to **Neon PostgreSQL** over SSL when configured.

---

## Tech Stack & Project Structure

- **Frontend:** React 19, TypeScript, Tailwind CSS v4, Lucide Icons, Vite
- **Backend:** Express.js, TypeScript (`tsx`), Stateless HMAC-SHA256 Bearer Authentication (`scrypt` password hashing)
- **Database:** `pg` (Neon PostgreSQL) with automatic fallback to `node:sqlite`
- **Deployment:** Vercel (`vercel.json` + `/api/index.ts` serverless entry)

```text
.
├── api/
│   └── index.ts                 # Vercel serverless entry point
├── server/
│   ├── app.ts                   # Express app factory & API mounting
│   ├── auth.ts                  # scrypt password hashing & HMAC-SHA256 tokens
│   ├── db.ts                    # PostgreSQL / SQLite connection, schema init & seeding
│   └── routes.ts                # REST API endpoints & Admin DB control
├── src/
│   ├── components/
│   │   └── StatusText.tsx       # Reusable status display component
│   │   ├── AuthScreen.tsx       # Sign-in, teacher registration & demo login buttons
│   │   ├── OverviewView.tsx     # Dashboard KPIs, section summaries & recent logs
│   │   ├── SectionsView.tsx     # Admin: Teachers & Subjects + Class Sections; Teacher: My Subjects
│   │   ├── StudentsView.tsx     # Student roster, filtering, CSV export & soft archive
│   │   ├── GradebookView.tsx    # Averages, Scores, Assessments, Attendance & Report Card modal
│   │   ├── AuditLogsView.tsx    # Audit review queue & log maintenance
│   │   ├── CatalogDirectoryView.tsx # Admin courses, subjects & teacher directory
│   │   └── DatabaseControlView.tsx  # Admin direct table CRUD, SQL console & reset (menu hidden)
│   ├── lib/
│   │   ├── api.ts               # Fetch wrapper with Bearer token & CSV download
│   │   └── router.ts            # Lightweight SPA history router
│   ├── App.tsx                  # Main layout, navigation drawer & route resolver
│   └── types.ts                 # Shared TypeScript interfaces matching all 12 tables
├── neon_postgres_setup.sql      # Standalone PostgreSQL schema & seed script for Neon
├── server.ts                    # Local/Node dev & production server (port 3000)
├── vercel.json                  # Vercel API & SPA routing rules
└── .env.example                 # Minimal environment template (DATABASE_URL & SESSION_SECRET)
```

---

## Quick Start (Run Locally)

### 1. Prerequisites
- **Node.js 22+** (required for built-in `node:sqlite` support if running without PostgreSQL)
- **npm**

### 2. Install dependencies
```bash
npm install
```

### 3. Configure environment variables (Optional for local testing)
Copy `.env.example` to `.env`:
```bash
cp .env.example .env
```

- **Option A — Fastest (SQLite fallback):** Leave `DATABASE_URL` empty or skip creating `.env`. The server will automatically create and seed `data/sms.db`.
- **Option B — Neon PostgreSQL:** Paste your Neon connection string into `DATABASE_URL` in `.env` (see [Tutorial 3](#tutorial-3-connect-your-neon-postgresql-database)).

Generate a strong `SESSION_SECRET` with Node:
```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

### 4. Start the app
```bash
npm run dev
```
Open **http://localhost:3000** in your browser. Look at your terminal logs — the server will clearly print which database it connected to:
- `[DB] Connecting to PostgreSQL (...)` when `DATABASE_URL` or `SERVICE_URI` is set, or
- `[DB] No DATABASE_URL/SERVICE_URI configured — using local SQLite fallback (data/sms.db).` when running locally without PostgreSQL.

### Demo Accounts (Auto-Seeded)
You can click the **Quick Demo Access** cards on the login page or enter these manually:

| Role | Name | Email | Password |
| :--- | :--- | :--- | :--- |
| **Administrator** | Rafael Lim | `rafael.lim@sample.ph` | `admin123` |
| **Teacher** | Maria Reyes | `maria.reyes@sample.ph` | `teacher123` |
| **Teacher** | Joseph Cruz | `joseph.cruz@sample.ph` | `teacher123` |

---

## How the System Works

### 1. Authentication & Role Separation
- Passwords are salted and hashed using `crypto.scryptSync`. (Pre-seeded sample SQL placeholders such as `hash_T01` / `hash_A01` are also supported for `teacher123` / `admin123`.)
- Signing in issues a signed stateless **HMAC-SHA256 Bearer token** stored in `localStorage`, making the backend compatible with serverless platforms like Vercel.
- **Admin / Registrar (`requireAdmin`):** Owns school setup, teacher account creation, assigning **Teachers to Subjects** (auto-synced to linked courses/sections via `SectionSubject`), section management, enrollment/transfers/archiving, audit review, and `/database` control (sidebar link hidden for now). Grade/assessment/attendance write endpoints return `403 Forbidden` for Admins.
- **Teacher (`requireTeacher`):** Read-only on **My Subjects** and enrolled students. Exclusively manages assessments, student scores (`0 ≤ score ≤ MaxScore`), and daily attendance strictly scoped to the subjects assigned to them (even if another teacher teaches a different subject in the same section).

### 2. Grade Average & Standing Computation
- **Per-Subject Average:** `SUM(Score) / SUM(MaxScore) × 100` (rounded to 1 decimal place).
- **Overall Student Average:** Equal-weight mean of all per-subject averages with at least one graded assessment.
- **Equivalent Grade Scale:** `96–100: 1.00`, `92–95.9: 1.25`, `87–91.9: 1.50`, `82–86.9: 1.75`, `77–81.9: 2.00`, `72–76.9: 2.25`, `67–71.9: 2.50`, `63–66.9: 2.75`, `60–62.9: 3.00`, `<60: 5.00`.
- **Academic Standing:** `Passed` (`≥ 60%`), `At Risk` (`< 60%`), or `No Grades`.
- **Attendance Rate:** `(Present + Late + Excused) / total sessions × 100` (computed separately from scores to avoid double-counting).

### 3. How Audit Logging & Admin Review Work
- **Immediate Execution + Accountability:** Every create, update, and delete operation executes immediately against the database and records a row in the `Log` table.
- **Pending vs. Approved Status:**
  - Administrative operations performed by an **Admin** are logged as `Approved`.
  - Grade edits and deletions performed by a **Teacher** require a written `Reason` (at least 3 characters) and are logged as `Pending` for Admin review.
  - Routine events (`LOGIN`, `REGISTER`, assessment creation/updates, `Attendance` saves, `CLEANUP`) are logged as `Logged`.
- **Soft Archive & Restore for Students:**
  - Archiving a student (`DELETE /api/students/:id`) sets `Student.Status = 'Archived'` instead of permanently deleting the row, preserving grade and attendance history. Admins can filter by status (`Active`, `Archived`, `Deleted`, `All`) and restore archived students from the Edit modal.
- **Log Capacity Maintenance:**
  - Admins can set a log threshold (default `50`) and prune old non-pending or system (`Logged`) entries without ever deleting `Pending` review items.

---

## Step-by-Step Tutorials

### Tutorial 1: Admin / Registrar Workflow
1. **Sign in** as **Rafael Lim** (`rafael.lim@sample.ph` / `admin123`).
2. **Manage the Academic Catalog (`/catalog`):**
   - Add **Courses**, **Subjects**, map/remove subjects in **Course-Subject** curriculum mappings, and create **Teacher** accounts via **Add Teacher**.
3. **Assign Teachers to Subjects & Manage Sections (`/sections`):**
   - On the **Teachers & Subjects** tab, assign or remove subjects directly on each teacher (linked courses and sections update automatically).
   - Switch to the **Class Sections** tab to open, edit, or delete sections — new sections automatically inherit the teacher assigned to each course subject.
4. **Manage Student Enrollment (`/students`):**
   - Enroll new students, edit details, transfer sections, filter by status (`Active`/`Archived`/`Deleted`), archive with a reason, or restore archived students.
5. **Monitor Grades Read-Only (`/gradebook`):**
   - Review **Student Averages**, click any student to inspect their **Report Card**, browse raw scores/assessments, and check attendance without any grade-editing controls.
6. **Review Audit Logs (`/audit-logs`) & Direct Database Control (`/database`):**
   - Approve or reject `Pending` teacher grade changes, prune resolved logs under **Maintenance**, or inspect/edit all 12 tables and run single-statement SQL queries in `/database`.

---

### Tutorial 2: Teacher Workflow
1. **Sign in** as `maria.reyes@sample.ph` (`teacher123`), or click **New teacher? Register** to create a fresh teacher account (an Admin must then assign subjects to the account before grading).
2. **View My Subjects (`/sections`) & Students (`/students`):**
   - Browse the subjects you manage (for example, *Programming* and *Data Structures* across `BSIT` and `BSCS`), jump to enrolled students per section, export CSVs, and click any student to inspect their **Report Card**.
3. **Manage Assessments, Scores & Attendance (`/gradebook`):**
   - **Student Averages** (`/gradebook/averages`) -> monitor per-student average %, equivalent grade, standing (`Passed` / `At Risk`), attendance %, and export CSV.
   - **Assessments** (`/gradebook/assessments`) -> create, edit, or delete (if ungraded) assessments for subjects you teach, and enter quick scores for enrolled students.
   - **Student Scores** (`/gradebook/scores`) -> record scores (`0 ≤ score ≤ MaxScore`), or edit/delete existing scores with a mandatory audit reason (`≥ 3` characters).
   - **Attendance Log** (`/gradebook/attendance`) -> select a Section, Subject, and Date, mark each student `Present`, `Late`, `Absent`, or `Excused`, and click **Save Attendance**.
4. **Track Your Changes (`/audit-logs`):**
   - Open **My Audit Log** in the sidebar to see which of your submitted grade edits/deletions are `Pending`, `Approved`, or `Rejected`.

---

### Tutorial 3: Connect Your Neon PostgreSQL Database
1. Create a free project in the **[Neon Console](https://console.neon.tech)** and copy your **Connection String** (choose **Pooled** or direct `postgresql://...`).
2. Put it in your `.env` file (`DATABASE_URL` or `SERVICE_URI` are both accepted):
   ```env
   DATABASE_URL="postgresql://neondb_owner:YOUR_PASSWORD@ep-your-host.region.aws.neon.tech/neondb?sslmode=require"
   SESSION_SECRET="your-64-char-random-hex-secret"
   ```
3. **Choose how to initialize the tables & seed data:**
   - **Automatic on Startup:** Just run `npm run dev` (or deploy to Vercel). On the first request, ScholarLedger creates all 12 quoted PascalCase tables (`CREATE TABLE IF NOT EXISTS`) and seeds the default sample dataset if `"Course"` is empty.
   - **Manual via Neon SQL Editor / DBeaver:** Open `neon_postgres_setup.sql` in the Neon SQL Editor (or DBeaver) and run it to create all 12 tables, truncate any existing data, seed all default records, and sync PostgreSQL identity sequences.

---

### Tutorial 4: Reset & Re-seed via Bruno / API
You can wipe and re-seed the database externally using **Bruno** or `curl` via `POST /api/admin/db/clear`.

- **Local URL:** `http://localhost:3000/api/admin/db/clear`
- **Deployed URL:** `https://your-app.vercel.app/api/admin/db/clear`
- **Method:** `POST`
- **Headers:**
  - `Content-Type: application/json`
  - **Authentication (pick one):**
    - `Authorization: Bearer <admin_token>`, **or**
    - `x-setup-secret: <your SESSION_SECRET>`
    - *(If the `Admin` table currently has `0` rows, the endpoint allows bootstrapping without a token.)*
- **Body (Reset & Re-seed):**
  ```json
  {
    "mode": "reseed",
    "includeAdmins": true
  }
  ```
- **Body (Clear Academic Data Only):**
  ```json
  {
    "mode": "academic"
  }
  ```

---

### Tutorial 5: Deploy to Vercel
1. **Push this repository to GitHub.**
2. In the **Vercel Dashboard**, click **Add New -> Project** and import your GitHub repo.
3. Add the following **Environment Variables** in Vercel Project Settings:
   - `DATABASE_URL` = your Neon PostgreSQL connection string (`postgresql://...?sslmode=require`)
   - `SESSION_SECRET` = your generated 32+ character random secret
   > **Important:** Do not skip `DATABASE_URL` on Vercel — serverless functions do not persist local SQLite files across deployments.
4. Click **Deploy**.
   - `vercel.json` automatically builds the Vite frontend (`npm run build`), routes `/api/*` requests to `/api/index.ts`, and rewrites all frontend routes (`/overview`, `/sections`, `/gradebook`, `/database`, etc.) to `/index.html`.
5. Verify deployment by visiting `https://your-app.vercel.app/api/health` — it should return `{"ok":true,"database":"postgres","target":"PostgreSQL (.../neondb)"}`.

---

## Database Schema (12 Tables)

All table and column names use exact double-quoted PascalCase (`"Course"`, `"CourseID"`, etc.) across both PostgreSQL and SQLite:

| Layer | Table | Purpose |
| :--- | :--- | :--- |
| **Catalog** | `Course` | Degree programs (`CourseID`, `CourseName`) |
| **Catalog** | `Subject` | Academic subjects (`SubjectID`, `SubjectName`) |
| **Catalog** | `CourseSubject` | Links subjects to courses (`CourseID`, `SubjectID`) |
| **Accounts** | `Teacher` | Faculty accounts (`TeacherID`, `Name`, `Email`, `Password`) |
| **Accounts** | `Admin` | Administrator accounts (`AdminID`, `Name`, `Email`, `Password`) |
| **Sections** | `Section` | Class sections (`SectionID`, `CourseID`, `SectionName`) |
| **Sections** | `SectionSubject` | Assigns a Teacher + Subject to a Section |
| **Students** | `Student` | Enrolled students (`StudentID`, `SectionID`, `Name`, `Email`, `Status`) |
| **Records** | `Assessment` | Exams, quizzes, projects, assignments per subject |
| **Records** | `StudentScore` | Student grades & remarks per assessment |
| **Records** | `Attendance` | Daily attendance status per student & subject |
| **Audit** | `Log` | Change history, reasons, actor IDs & `Pending`/`Approved`/`Rejected`/`Logged` status |

---

## Routes & API Reference

### Frontend Routes (SPA)
| Path | Access | View |
| :--- | :--- | :--- |
| `/login`, `/register` | Public | Sign-in & Teacher registration |
| `/overview` | Teacher & Admin | Metrics, class/school average, attendance rate & at-risk count |
| `/sections`, `/faculty`, `/my-subjects` | Teacher & Admin | Admin: Teachers & Subjects list + Class Sections; Teacher: My Subjects view |
| `/students`, `/sections/:id/students` | Teacher & Admin | Enrollment roster, averages & Report Card modal (Admin CRUD) |
| `/gradebook`, `/gradebook/averages` | Teacher & Admin | Student averages, equivalent grades & standing (Admin read-only) |
| `/gradebook/scores` | Teacher & Admin | Student scores ledger (Teacher write, Admin read-only) |
| `/gradebook/assessments` | Teacher & Admin | Assessment definitions & quick grading (Teacher write, Admin read-only) |
| `/gradebook/attendance` | Teacher & Admin | Daily attendance tracker (Teacher write, Admin read-only) |
| `/audit-logs` | Teacher & Admin | Audit log & Admin approval queue |
| `/catalog` | Admin only | Courses, subjects, curriculum mappings & faculty directory |
| `/database` | Admin only | Direct DB table editor, SQL console & reset (menu hidden in sidebar) |

### Core Backend Endpoints (`/api/*`)
| Endpoint | Auth | Description |
| :--- | :--- | :--- |
| `GET /api/health` | Public | Health check + active DB driver & target |
| `POST /api/auth/login`, `/register` | Public | Authenticate or register a teacher |
| `GET /api/auth/me` | Authenticated | Verify Bearer token & return current user |
| `GET /api/dashboard` | Authenticated | Role-scoped overview metrics, averages & attendance |
| `POST /api/teachers` | Admin | Create a teacher account |
| `GET /api/teacher-subjects` | Authenticated | List teachers with their managed subjects & linked courses |
| `POST/DELETE /api/teacher-subjects` | Admin | Assign or unassign a subject for a teacher across all linked courses/sections |
| `DELETE /api/course-subjects` | Admin | Remove a subject from a course curriculum |
| `GET /api/sections` | Authenticated | List sections (teacher-scoped or all for Admin) |
| `POST/PUT/DELETE /api/sections` | Admin | Manage class sections |
| `POST/DELETE /api/section-subjects` | Admin | Assign or remove a teacher-subject teaching load |
| `GET /api/students` | Authenticated | List students with non-inflated average & attendance |
| `GET /api/students/:id/report` | Authenticated | Full student Report Card (per-subject averages + scores) |
| `POST/PUT/DELETE /api/students` | Admin | Enroll, edit, transfer, archive, or restore students |
| `GET /api/grade-summary` | Authenticated | Role-scoped table of student averages & standing |
| `GET /api/assessments` | Authenticated | List subject assessments |
| `POST/PUT/DELETE /api/assessments` | Teacher | Create, update, or delete ungraded assessments |
| `GET /api/scores` | Authenticated | Read student score ledger |
| `POST/PUT/DELETE /api/scores` | Teacher | Record, edit, or delete scores (`0 ≤ score ≤ MaxScore`, reason required) |
| `GET /api/attendance` | Authenticated | Read attendance for a section, subject & date |
| `POST /api/attendance` | Teacher | Batch-save attendance for a date |
| `GET /api/logs` | Authenticated | Filtered audit logs (teacher-scoped or all for Admin) |
| `POST /api/logs/:id/review` | Admin | Approve or reject a `Pending` log entry |
| `GET/POST /api/logs/maintenance` | Admin | Configure threshold & prune non-pending logs |
| `GET/POST/PUT/DELETE /api/admin/db/*` | Admin | Table overview, row CRUD, single-statement SQL console |
| `POST /api/admin/db/clear` | Admin / Setup Secret | Clear academic tables or reset & re-seed defaults |

### Members 
* Bryle Jay M. Palitoc
* Grefin Gregg C. Taguran
* Lavern Kate A. Abejuela
* Jet Clev R. Tion
* John Rushell P. Valmoria
