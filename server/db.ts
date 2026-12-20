import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import type { Pool, PoolConfig } from 'pg';
import { hashPassword } from './auth.ts';

export type DbDriver = 'postgres' | 'sqlite';

interface SqliteDbLike {
  exec(sql: string): void;
  prepare(sql: string): {
    all(...params: unknown[]): unknown[];
    get(...params: unknown[]): unknown;
    run(...params: unknown[]): { lastInsertRowid: number | bigint; changes: number | bigint };
  };
}

declare global {
  var __smsPgPool: Pool | undefined;
  var __smsSqliteDb: SqliteDbLike | undefined;
  var __smsInitPromise: Promise<void> | undefined;
  var __smsPgParsersConfigured: boolean | undefined;
}

function getPostgresUri(): string | null {
  const uri =
    process.env.DATABASE_URL?.trim() ||
    process.env.SERVICE_URI?.trim() ||
    process.env.POSTGRES_URL?.trim() ||
    process.env.POSTGRES_PRISMA_URL?.trim() ||
    process.env.NEON_DATABASE_URL?.trim();

  if (!uri) return null;
  if (!/^postgres(ql)?:\/\//i.test(uri)) return null;
  if (uri.includes('YOUR_PASSWORD') || uri.includes('ep-your-host')) return null;
  return uri;
}

export function getDbDriver(): DbDriver {
  if (getPostgresUri() || process.env.PGHOST?.trim()) {
    return 'postgres';
  }
  return 'sqlite';
}

export const SCHEMA_TABLES = [
  'Course',
  'Subject',
  'CourseSubject',
  'Teacher',
  'Admin',
  'Section',
  'SectionSubject',
  'Student',
  'Assessment',
  'StudentScore',
  'Attendance',
  'Log',
] as const;

export type SchemaTableName = (typeof SCHEMA_TABLES)[number];

export const TABLE_AUTO_PK: Partial<Record<SchemaTableName, string>> = {
  Course: 'CourseID',
  Subject: 'SubjectID',
  Teacher: 'TeacherID',
  Admin: 'AdminID',
  Section: 'SectionID',
  SectionSubject: 'SectionSubjectID',
  Student: 'StudentID',
  Assessment: 'AssessmentID',
  StudentScore: 'ScoreID',
  Attendance: 'AttendanceID',
  Log: 'LogID',
};

function resolvePostgresDatabase(pathName?: string): string {
  const envDb = process.env.PGDATABASE?.trim();
  if (envDb) return envDb;
  const cleaned = (pathName || '').replace(/^\//, '').trim();
  return cleaned || 'neondb';
}

export function getDbConnectionSummary(): string {
  if (getDbDriver() === 'postgres') {
    const uri = getPostgresUri();
    if (uri) {
      try {
        const parsed = new URL(uri);
        const dbName = resolvePostgresDatabase(parsed.pathname);
        const port = parsed.port || '5432';
        return `PostgreSQL (${parsed.hostname}:${port}/${dbName})`;
      } catch {
        return 'PostgreSQL (configured via URI)';
      }
    }
    const host = process.env.PGHOST?.trim() || 'localhost';
    const port = process.env.PGPORT || '5432';
    const dbName = resolvePostgresDatabase();
    return `PostgreSQL (${host}:${port}/${dbName})`;
  }
  return `SQLite fallback (${path.join('data', 'sms.db')})`;
}

export function nowSqlTimestamp(): string {
  return new Date().toISOString().slice(0, 19).replace('T', ' ');
}

function resolveSslConfig(sslModeFromUri?: string | null, hostname?: string): PoolConfig['ssl'] {
  const sslMode = (
    process.env.PGSSLMODE?.trim() ||
    sslModeFromUri?.trim() ||
    ''
  ).toLowerCase();

  if (sslMode === 'disable') {
    return undefined;
  }

  const rawCa = process.env.PG_SSL_CA?.trim() || process.env.MYSQL_SSL_CA?.trim();
  if (rawCa) {
    const pem = rawCa.includes('-----BEGIN')
      ? rawCa.replace(/\\n/g, '\n')
      : Buffer.from(rawCa, 'base64').toString('utf8');
    return {
      ca: pem,
      rejectUnauthorized: process.env.PG_SSL_REJECT_UNAUTHORIZED !== 'false',
    };
  }

  const sslRequired =
    sslMode === 'require' ||
    sslMode === 'verify-ca' ||
    sslMode === 'verify-full' ||
    sslMode === 'prefer' ||
    Boolean(hostname?.includes('neon.tech')) ||
    Boolean(hostname && hostname !== 'localhost' && hostname !== '127.0.0.1');

  if (sslRequired) {
    return {
      rejectUnauthorized: process.env.PG_SSL_REJECT_UNAUTHORIZED === 'true',
    };
  }

  return undefined;
}

async function getPgPool(): Promise<Pool> {
  if (globalThis.__smsPgPool) {
    return globalThis.__smsPgPool;
  }

  const pgModule = await import('pg');
  const { Pool: PgPool, types } = pgModule.default ?? pgModule;

  if (!globalThis.__smsPgParsersConfigured) {
    // Keep COUNT(*) int8 and NUMERIC(5,2) as JS numbers for parity with SQLite
    types.setTypeParser(20, (val: string) => Number(val));
    types.setTypeParser(1700, (val: string) => Number(val));
    // Keep DATE and TIMESTAMP as plain SQL strings
    types.setTypeParser(1082, (val: string) => val);
    types.setTypeParser(1114, (val: string) => val.replace('T', ' ').slice(0, 19));
    types.setTypeParser(1184, (val: string) => val.replace('T', ' ').slice(0, 19));
    globalThis.__smsPgParsersConfigured = true;
  }

  const uri = getPostgresUri();
  let config: PoolConfig;

  if (uri) {
    const parsed = new URL(uri);
    const sslMode = parsed.searchParams.get('sslmode') || parsed.searchParams.get('ssl-mode');
    const optionsParam = parsed.searchParams.get('options') || undefined;
    config = {
      host: parsed.hostname,
      port: Number(parsed.port || 5432),
      user: decodeURIComponent(parsed.username),
      password: decodeURIComponent(parsed.password),
      database: resolvePostgresDatabase(parsed.pathname),
      ssl: resolveSslConfig(sslMode, parsed.hostname),
      options: optionsParam,
      max: 5,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
    };
  } else {
    const host = process.env.PGHOST!.trim();
    config = {
      host,
      port: Number(process.env.PGPORT || 5432),
      user: process.env.PGUSER?.trim() || 'postgres',
      password: process.env.PGPASSWORD || '',
      database: resolvePostgresDatabase(),
      ssl: resolveSslConfig(process.env.PGSSLMODE, host),
      max: 5,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
    };
  }

  globalThis.__smsPgPool = new PgPool(config);
  return globalThis.__smsPgPool;
}

async function getSqliteDb(): Promise<SqliteDbLike> {
  if (globalThis.__smsSqliteDb) {
    return globalThis.__smsSqliteDb;
  }
  const { DatabaseSync } = await import('node:sqlite');
  const dataDir = path.resolve(process.cwd(), 'data');
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }
  const dbPath = path.join(dataDir, 'sms.db');
  let sqlite = new DatabaseSync(dbPath);

  const oldTable = sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='courses'")
    .get() as { name: string } | undefined;
  const newTable = sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='Course'")
    .get() as { name: string } | undefined;
  if (oldTable && !newTable) {
    sqlite.close();
    fs.unlinkSync(dbPath);
    sqlite = new DatabaseSync(dbPath);
  }

  sqlite.exec('PRAGMA journal_mode = WAL;');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  globalThis.__smsSqliteDb = sqlite as unknown as SqliteDbLike;
  return globalThis.__smsSqliteDb;
}

/**
 * Translates positional `?` placeholders (outside single/double-quoted SQL literals)
 * into PostgreSQL `$1, $2, ...` placeholders.
 */
function translatePlaceholders(sql: string): string {
  let out = '';
  let paramIndex = 1;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'" && !inDouble) {
      out += ch;
      if (inSingle && sql[i + 1] === "'") {
        out += "'";
        i++;
      } else {
        inSingle = !inSingle;
      }
    } else if (ch === '"' && !inSingle) {
      out += ch;
      if (inDouble && sql[i + 1] === '"') {
        out += '"';
        i++;
      } else {
        inDouble = !inDouble;
      }
    } else if (ch === '?' && !inSingle && !inDouble) {
      out += `$${paramIndex++}`;
    } else {
      out += ch;
    }
  }
  return out;
}

function detectInsertPk(sql: string): string | null {
  if (!/^\s*INSERT\s+INTO\s+/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
    return null;
  }
  const match = sql.match(/^\s*INSERT\s+INTO\s+"?([A-Za-z0-9_]+)"?/i);
  if (!match) return null;
  const tableName = match[1] as SchemaTableName;
  return TABLE_AUTO_PK[tableName] ?? null;
}

export const db = {
  async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    if (getDbDriver() === 'postgres') {
      const pool = await getPgPool();
      const pgSql = params.length > 0 ? translatePlaceholders(sql) : sql;
      const res = await pool.query(pgSql, params);
      return res.rows as T[];
    }
    const sqlite = await getSqliteDb();
    return sqlite.prepare(sql).all(...params) as T[];
  },

  async queryOne<T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = []
  ): Promise<T | undefined> {
    if (getDbDriver() === 'postgres') {
      const pool = await getPgPool();
      const pgSql = params.length > 0 ? translatePlaceholders(sql) : sql;
      const res = await pool.query(pgSql, params);
      return (res.rows[0] as T) ?? undefined;
    }
    const sqlite = await getSqliteDb();
    return (sqlite.prepare(sql).get(...params) as T) ?? undefined;
  },

  async execute(
    sql: string,
    params: unknown[] = []
  ): Promise<{ insertId: number; affectedRows: number }> {
    if (getDbDriver() === 'postgres') {
      const pool = await getPgPool();
      let pgSql = params.length > 0 ? translatePlaceholders(sql) : sql;
      const autoPk = detectInsertPk(pgSql);
      if (autoPk) {
        pgSql = `${pgSql.replace(/;+\s*$/, '')} RETURNING "${autoPk}"`;
      }
      const res = await pool.query(pgSql, params);
      const insertId =
        autoPk && res.rows[0] ? Number((res.rows[0] as Record<string, unknown>)[autoPk] || 0) : 0;
      return {
        insertId,
        affectedRows: Number(res.rowCount || 0),
      };
    }
    const sqlite = await getSqliteDb();
    const res = sqlite.prepare(sql).run(...params);
    return {
      insertId: Number(res.lastInsertRowid || 0),
      affectedRows: Number(res.changes || 0),
    };
  },
};

export async function resetPostgresSequences(tables: readonly SchemaTableName[] = SCHEMA_TABLES): Promise<void> {
  if (getDbDriver() !== 'postgres') return;
  for (const tbl of tables) {
    const pk = TABLE_AUTO_PK[tbl];
    if (!pk) continue;
    await db.query(
      `SELECT setval(pg_get_serial_sequence('"${tbl}"', '${pk}'), COALESCE((SELECT MAX("${pk}") FROM "${tbl}"), 0) + 1, false)`
    );
  }
}

const POSTGRES_SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS "Course" (
    "CourseID" INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    "CourseName" VARCHAR(100) UNIQUE NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS "Subject" (
    "SubjectID" INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    "SubjectName" VARCHAR(100) NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS "CourseSubject" (
    "SubjectID" INTEGER NOT NULL REFERENCES "Subject"("SubjectID"),
    "CourseID" INTEGER NOT NULL REFERENCES "Course"("CourseID"),
    PRIMARY KEY ("CourseID", "SubjectID")
  )`,
  `CREATE TABLE IF NOT EXISTS "Teacher" (
    "TeacherID" INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    "Name" VARCHAR(100) NOT NULL,
    "Email" VARCHAR(100) UNIQUE NOT NULL,
    "Password" VARCHAR(255) NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS "Admin" (
    "AdminID" INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    "Name" VARCHAR(100) NOT NULL,
    "Email" VARCHAR(100) UNIQUE NOT NULL,
    "Password" VARCHAR(255) NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS "Section" (
    "SectionID" INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    "CourseID" INTEGER NOT NULL REFERENCES "Course"("CourseID"),
    "SectionName" VARCHAR(50) NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS "SectionSubject" (
    "SectionSubjectID" INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    "SectionID" INTEGER NOT NULL REFERENCES "Section"("SectionID"),
    "SubjectID" INTEGER NOT NULL REFERENCES "Subject"("SubjectID"),
    "TeacherID" INTEGER NOT NULL REFERENCES "Teacher"("TeacherID")
  )`,
  `CREATE TABLE IF NOT EXISTS "Student" (
    "StudentID" INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    "SectionID" INTEGER NOT NULL REFERENCES "Section"("SectionID"),
    "Name" VARCHAR(100) NOT NULL,
    "Email" VARCHAR(100) UNIQUE,
    "Status" VARCHAR(20) DEFAULT 'Active'
  )`,
  `CREATE TABLE IF NOT EXISTS "Assessment" (
    "AssessmentID" INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    "SubjectID" INTEGER NOT NULL REFERENCES "Subject"("SubjectID"),
    "Title" VARCHAR(100) NOT NULL,
    "MaxScore" NUMERIC(5,2) NOT NULL,
    "AssessmentType" VARCHAR(50) NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS "StudentScore" (
    "ScoreID" INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    "AssessmentID" INTEGER NOT NULL REFERENCES "Assessment"("AssessmentID"),
    "StudentID" INTEGER NOT NULL REFERENCES "Student"("StudentID"),
    "Score" NUMERIC(5,2) NOT NULL,
    "Remarks" VARCHAR(255)
  )`,
  `CREATE TABLE IF NOT EXISTS "Attendance" (
    "AttendanceID" INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    "StudentID" INTEGER NOT NULL REFERENCES "Student"("StudentID"),
    "SubjectID" INTEGER NOT NULL REFERENCES "Subject"("SubjectID"),
    "Date" DATE NOT NULL,
    "Status" VARCHAR(20) NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS "Log" (
    "LogID" INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    "TeacherID" INTEGER REFERENCES "Teacher"("TeacherID"),
    "AdminID" INTEGER REFERENCES "Admin"("AdminID"),
    "Reason" VARCHAR(255) NOT NULL,
    "ActionType" VARCHAR(10) NOT NULL,
    "AffectedTable" VARCHAR(20) NOT NULL,
    "AffectedRecordID" INTEGER NOT NULL,
    "Timestamp" TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    "Status" VARCHAR(10) DEFAULT 'Pending'
  )`,
];

const SQLITE_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS "Course" (
    "CourseID" INTEGER PRIMARY KEY AUTOINCREMENT,
    "CourseName" TEXT UNIQUE NOT NULL
  );

  CREATE TABLE IF NOT EXISTS "Subject" (
    "SubjectID" INTEGER PRIMARY KEY AUTOINCREMENT,
    "SubjectName" TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS "CourseSubject" (
    "SubjectID" INTEGER NOT NULL REFERENCES "Subject"("SubjectID"),
    "CourseID" INTEGER NOT NULL REFERENCES "Course"("CourseID"),
    PRIMARY KEY ("CourseID", "SubjectID")
  );

  CREATE TABLE IF NOT EXISTS "Teacher" (
    "TeacherID" INTEGER PRIMARY KEY AUTOINCREMENT,
    "Name" TEXT NOT NULL,
    "Email" TEXT UNIQUE NOT NULL,
    "Password" TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS "Admin" (
    "AdminID" INTEGER PRIMARY KEY AUTOINCREMENT,
    "Name" TEXT NOT NULL,
    "Email" TEXT UNIQUE NOT NULL,
    "Password" TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS "Section" (
    "SectionID" INTEGER PRIMARY KEY AUTOINCREMENT,
    "CourseID" INTEGER NOT NULL REFERENCES "Course"("CourseID"),
    "SectionName" TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS "SectionSubject" (
    "SectionSubjectID" INTEGER PRIMARY KEY AUTOINCREMENT,
    "SectionID" INTEGER NOT NULL REFERENCES "Section"("SectionID"),
    "SubjectID" INTEGER NOT NULL REFERENCES "Subject"("SubjectID"),
    "TeacherID" INTEGER NOT NULL REFERENCES "Teacher"("TeacherID")
  );

  CREATE TABLE IF NOT EXISTS "Student" (
    "StudentID" INTEGER PRIMARY KEY AUTOINCREMENT,
    "SectionID" INTEGER NOT NULL REFERENCES "Section"("SectionID"),
    "Name" TEXT NOT NULL,
    "Email" TEXT UNIQUE,
    "Status" TEXT DEFAULT 'Active'
  );

  CREATE TABLE IF NOT EXISTS "Assessment" (
    "AssessmentID" INTEGER PRIMARY KEY AUTOINCREMENT,
    "SubjectID" INTEGER NOT NULL REFERENCES "Subject"("SubjectID"),
    "Title" TEXT NOT NULL,
    "MaxScore" REAL NOT NULL,
    "AssessmentType" TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS "StudentScore" (
    "ScoreID" INTEGER PRIMARY KEY AUTOINCREMENT,
    "AssessmentID" INTEGER NOT NULL REFERENCES "Assessment"("AssessmentID"),
    "StudentID" INTEGER NOT NULL REFERENCES "Student"("StudentID"),
    "Score" REAL NOT NULL,
    "Remarks" TEXT
  );

  CREATE TABLE IF NOT EXISTS "Attendance" (
    "AttendanceID" INTEGER PRIMARY KEY AUTOINCREMENT,
    "StudentID" INTEGER NOT NULL REFERENCES "Student"("StudentID"),
    "SubjectID" INTEGER NOT NULL REFERENCES "Subject"("SubjectID"),
    "Date" TEXT NOT NULL,
    "Status" TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS "Log" (
    "LogID" INTEGER PRIMARY KEY AUTOINCREMENT,
    "TeacherID" INTEGER REFERENCES "Teacher"("TeacherID"),
    "AdminID" INTEGER REFERENCES "Admin"("AdminID"),
    "Reason" TEXT NOT NULL,
    "ActionType" TEXT NOT NULL,
    "AffectedTable" TEXT NOT NULL,
    "AffectedRecordID" INTEGER NOT NULL,
    "Timestamp" TEXT DEFAULT (datetime('now')),
    "Status" TEXT DEFAULT 'Pending'
  );
`;

export async function initDatabase(): Promise<void> {
  if (globalThis.__smsInitPromise) {
    return globalThis.__smsInitPromise;
  }

  globalThis.__smsInitPromise = (async () => {
    const driver = getDbDriver();
    if (driver === 'postgres') {
      const summary = getDbConnectionSummary();
      console.log(`[DB] Connecting to ${summary}...`);
      try {
        for (const stmt of POSTGRES_SCHEMA_STATEMENTS) {
          await db.execute(stmt);
        }
        console.log(`[DB] Connected and verified schema on ${summary}.`);
      } catch (err) {
        console.error(`[DB] Failed to initialize ${summary}:`, err);
        throw err;
      }
    } else {
      console.warn(
        `[DB] No DATABASE_URL/SERVICE_URI configured — using local ${getDbConnectionSummary()}.`
      );
      const sqlite = await getSqliteDb();
      sqlite.exec(SQLITE_SCHEMA_SQL);
      console.log(`[DB] Initialized local SQLite fallback database at ${path.resolve(process.cwd(), 'data', 'sms.db')}.`);
    }
    await seedIfEmpty();
  })().catch((err) => {
    globalThis.__smsInitPromise = undefined;
    throw err;
  });

  return globalThis.__smsInitPromise;
}

export async function seedIfEmpty(): Promise<void> {
  const defaultTeacherHash = hashPassword('teacher123');
  const defaultAdminHash = hashPassword('admin123');

  const admins: Array<[string, string]> = [
    ['Rafael Lim', 'rafael.lim@sample.ph'],
    ['Sheila Ortega', 'sheila.ortega@sample.ph'],
    ['Ben Aquino', 'ben.aquino@sample.ph'],
    ['Diana Policarpio', 'diana.policarpio@sample.ph'],
    ['Ernesto Magsaysay', 'ernesto.magsaysay@sample.ph'],
    ['Felicia Zamora', 'felicia.zamora@sample.ph'],
    ['Gerald Tan', 'gerald.tan@sample.ph'],
    ['Hannah Lacson', 'hannah.lacson@sample.ph'],
    ['Ivan Moreno', 'ivan.moreno@sample.ph'],
    ['Janine Soriano', 'janine.soriano@sample.ph'],
  ];

  const courseCount = await db.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM "Course"');
  if ((courseCount?.c ?? 0) > 0) {
    const adminCount = await db.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM "Admin"');
    if ((adminCount?.c ?? 0) === 0) {
      for (const [name, email] of admins) {
        await db.execute('INSERT INTO "Admin" ("Name", "Email", "Password") VALUES (?, ?, ?)', [
          name,
          email,
          defaultAdminHash,
        ]);
      }
      await resetPostgresSequences(['Admin']);
    }
    return;
  }

  const courses = ['BSIT', 'BSCS', 'BSIS', 'BSEMC', 'BSCpE', 'BSECE', 'BSEE', 'BSCE', 'BSArch', 'BSTM'];
  for (const name of courses) {
    await db.execute('INSERT INTO "Course" ("CourseName") VALUES (?)', [name]);
  }

  const subjects = [
    'Programming',
    'Fundamentals of Database Systems',
    'Data Structures',
    'Discrete Math',
    'Database Systems',
    'Web Systems',
    'Networking',
    'Calculus 1',
    'Tech Writing',
    'Physics',
    'Philippine History',
  ];
  for (const name of subjects) {
    await db.execute('INSERT INTO "Subject" ("SubjectName") VALUES (?)', [name]);
  }

  const courseSubjects: Array<[number, number]> = [
    [1, 1], [1, 2], [1, 3], [1, 4], [1, 5], [1, 6], [1, 7], // BSIT
    [2, 1], [2, 3], [2, 4], [2, 8],                         // BSCS
    [3, 5], [3, 8],                                         // BSIS
    [4, 9],                                                 // BSEMC
    [5, 10],                                                // BSCpE
    [6, 10],                                                // BSECE
    [7, 11],                                                // BSEE
    [8, 10],                                                // BSCE
    [9, 8], [9, 11],                                        // BSArch
  ];
  for (const [cid, sid] of courseSubjects) {
    await db.execute('INSERT INTO "CourseSubject" ("CourseID", "SubjectID") VALUES (?, ?)', [
      cid,
      sid,
    ]);
  }

  const teachers: Array<[string, string]> = [
    ['Maria Reyes', 'maria.reyes@sample.ph'],
    ['Joseph Cruz', 'joseph.cruz@sample.ph'],
    ['Rhea Santos', 'rhea.santos@sample.ph'],
    ['Carlo Bautista', 'carlo.bautista@sample.ph'],
    ['Jennifer Villanueva', 'jennifer.villanueva@sample.ph'],
    ['Paolo Mendoza', 'paolo.mendoza@sample.ph'],
    ['Katrina Ramos', 'katrina.ramos@sample.ph'],
    ['Mark Flores', 'mark.flores@sample.ph'],
    ['Cheryl Navarro', 'cheryl.navarro@sample.ph'],
    ['Rodel Castillo', 'rodel.castillo@sample.ph'],
  ];
  for (const [name, email] of teachers) {
    await db.execute('INSERT INTO "Teacher" ("Name", "Email", "Password") VALUES (?, ?, ?)', [
      name,
      email,
      defaultTeacherHash,
    ]);
  }

  const adminCount = await db.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM "Admin"');
  if ((adminCount?.c ?? 0) === 0) {
    for (const [name, email] of admins) {
      await db.execute('INSERT INTO "Admin" ("Name", "Email", "Password") VALUES (?, ?, ?)', [
        name,
        email,
        defaultAdminHash,
      ]);
    }
  }

  const sections: Array<[number, string]> = [
    [1, 'IT2R2'],
    [1, 'IT2R1'],
    [2, 'CS1A'],
    [3, 'IS3B'],
    [4, 'EMC2A'],
    [5, 'CPE1A'],
    [6, 'ECE2B'],
    [7, 'EE3A'],
    [8, 'CE1C'],
    [9, 'ARCH2A'],
  ];
  for (const [cid, name] of sections) {
    await db.execute('INSERT INTO "Section" ("CourseID", "SectionName") VALUES (?, ?)', [cid, name]);
  }

  // Teacher -> Subject mapping (each subject automatically applies to all courses/sections taking it)
  const subjectTeacherMap: Record<number, number> = {
    1: 1,  // Programming -> Maria Reyes (BSIT, BSCS)
    3: 1,  // Data Structures -> Maria Reyes (BSIT, BSCS)
    6: 2,  // Web Systems -> Joseph Cruz (BSIT)
    7: 2,  // Networking -> Joseph Cruz (BSIT)
    2: 3,  // Fundamentals of Database Systems -> Rhea Santos (BSIT)
    5: 3,  // Database Systems -> Rhea Santos (BSIT, BSIS)
    4: 4,  // Discrete Math -> Carlo Bautista (BSIT, BSCS)
    8: 5,  // Calculus 1 -> Jennifer Villanueva (BSCS, BSIS, BSArch)
    9: 6,  // Tech Writing -> Paolo Mendoza (BSEMC)
    10: 7, // Physics -> Katrina Ramos (BSCpE, BSECE, BSCE)
    11: 8, // Philippine History -> Mark Flores (BSEE, BSArch)
  };
  for (let secIdx = 0; secIdx < sections.length; secIdx++) {
    const sectionId = secIdx + 1;
    const [courseId] = sections[secIdx];
    for (const [csCourseId, subId] of courseSubjects) {
      if (csCourseId !== courseId) continue;
      const teacherId = subjectTeacherMap[subId];
      if (!teacherId) continue;
      await db.execute(
        'INSERT INTO "SectionSubject" ("SectionID", "SubjectID", "TeacherID") VALUES (?, ?, ?)',
        [sectionId, subId, teacherId]
      );
    }
  }

  const students: Array<[number, string, string, string]> = [
    [1, 'Alyssa Cabrera', 'alyssa.cabrera@student.sample.ph', 'Active'],
    [1, 'Benedict Uy', 'benedict.uy@student.sample.ph', 'Active'],
    [1, 'Carla Pacana', 'carla.pacana@student.sample.ph', 'Active'],
    [2, 'Dennis Lagura', 'dennis.lagura@student.sample.ph', 'Active'],
    [2, 'Elaine Tumulak', 'elaine.tumulak@student.sample.ph', 'Active'],
    [3, 'Francis Abad', 'francis.abad@student.sample.ph', 'Active'],
    [4, 'Gwen Salcedo', 'gwen.salcedo@student.sample.ph', 'Active'],
    [5, 'Harvey Matunog', 'harvey.matunog@student.sample.ph', 'Active'],
    [6, 'Isabel Tan', 'isabel.tan@student.sample.ph', 'Active'],
    [7, 'Jericho Ochavillo', 'jericho.ochavillo@student.sample.ph', 'Active'],
    [8, 'Kyla Pabillore', 'kyla.pabillore@student.sample.ph', 'Active'],
    [9, 'Lorenzo Dagohoy', 'lorenzo.dagohoy@student.sample.ph', 'Archived'],
    [10, 'Maricel Ybanez', 'maricel.ybanez@student.sample.ph', 'Active'],
  ];
  for (const [secId, name, email, status] of students) {
    await db.execute(
      'INSERT INTO "Student" ("SectionID", "Name", "Email", "Status") VALUES (?, ?, ?, ?)',
      [secId, name, email, status]
    );
  }

  const assessments: Array<[number, string, number, string]> = [
    [1, 'Midterm Practical Coding Exam', 20, 'Exam'],
    [3, 'Binary Trees & Stacks Evaluation', 50, 'Exam'],
    [4, 'Logic & Sets Quiz', 30, 'Quiz'],
    [5, 'Database Normalization Project', 100, 'Project'],
    [6, 'REST API Assignment', 50, 'Assignment'],
    [7, 'Subnetting Lab', 20, 'Assignment'],
    [8, 'Limits & Derivatives Quiz', 40, 'Quiz'],
    [9, 'Technical Spec Draft', 10, 'Assignment'],
    [10, 'Kinematics Lab Report', 40, 'Project'],
    [11, 'Primary Source Reflection', 20, 'Assignment'],
  ];
  for (const [subId, title, maxScore, type] of assessments) {
    await db.execute(
      'INSERT INTO "Assessment" ("SubjectID", "Title", "MaxScore", "AssessmentType") VALUES (?, ?, ?, ?)',
      [subId, title, maxScore, type]
    );
  }

  const scores: Array<[number, number, number, string | null]> = [
    [1, 1, 18, 'Complete test cases'],
    [2, 1, 42, 'Strong implementation'],
    [4, 1, 91, 'Well-normalized ERD'],
    [1, 2, 15, 'Minor syntax issues'],
    [3, 2, 27, null],
    [2, 2, 31, 'Needs practice on tree traversal'],
    [4, 3, 88, 'Missing peer form'],
    [3, 3, 19, 'Review truth tables'],
    [1, 3, 14, 'Missed edge cases'],
    [5, 4, 45, null],
    [6, 4, 18, 'Accurate CIDR blocks'],
    [6, 5, 16, 'Missing Lab report 1'],
    [5, 5, 34, 'Late submission'],
    [1, 6, 17, 'Solid practical output'],
    [7, 7, 34, 'Missing Problem Set 2'],
    [8, 8, 9, null],
    [9, 9, 38, 'Clear methodology'],
    [10, 10, 17, 'Missing citation'],
    [10, 13, 18, 'Insightful analysis'],
  ];
  for (const [assId, stuId, score, remarks] of scores) {
    await db.execute(
      'INSERT INTO "StudentScore" ("AssessmentID", "StudentID", "Score", "Remarks") VALUES (?, ?, ?, ?)',
      [assId, stuId, score, remarks]
    );
  }

  const attendanceRows: Array<[number, number, string, string]> = [
    [1, 1, '2026-10-01', 'Present'],
    [2, 1, '2026-10-01', 'Late'],
    [3, 1, '2026-10-01', 'Present'],
    [1, 1, '2026-10-03', 'Present'],
    [2, 1, '2026-10-03', 'Absent'],
    [3, 1, '2026-10-03', 'Excused'],
    [4, 6, '2026-10-02', 'Present'],
    [5, 6, '2026-10-02', 'Absent'],
    [13, 11, '2026-10-02', 'Present'],
  ];
  for (const [stuId, subId, date, status] of attendanceRows) {
    await db.execute(
      'INSERT INTO "Attendance" ("StudentID", "SubjectID", "Date", "Status") VALUES (?, ?, ?, ?)',
      [stuId, subId, date, status]
    );
  }

  const logs: Array<[number | null, number | null, string, string, string, number, string, string]> = [
    [1, 1, 'Corrected exam score after recheck', 'EDIT', 'StudentScore', 2, '2026-09-01 09:15:00', 'Approved'],
    [null, 1, 'Archived withdrawn student', 'DELETE', 'Student', 12, '2026-09-03 10:40:00', 'Approved'],
    [null, 2, 'Enrolled transferee into CS1A', 'ADD', 'Student', 6, '2026-09-04 14:05:00', 'Approved'],
    [4, 2, 'Wrong student encoded', 'EDIT', 'StudentScore', 15, '2026-09-08 11:20:00', 'Rejected'],
    [null, 3, 'Opened ARCH2A section for term', 'ADD', 'Section', 10, '2026-09-10 15:45:00', 'Approved'],
    [6, 3, 'Lab result encoded', 'ADD', 'StudentScore', 17, '2026-09-15 08:30:00', 'Approved'],
    [7, null, 'Recheck quiz score key item #4', 'EDIT', 'StudentScore', 18, '2026-09-29 13:00:00', 'Pending'],
    [2, null, 'Late submission penalty adjusted', 'EDIT', 'StudentScore', 13, '2026-09-30 10:10:00', 'Pending'],
    [1, null, 'Added bonus test case credit', 'EDIT', 'StudentScore', 1, '2026-10-01 09:50:00', 'Pending'],
    [1, null, 'Practical exam rubric update', 'EDIT', 'StudentScore', 4, '2026-10-02 16:25:00', 'Pending'],
  ];
  for (const [tId, aId, reason, action, table, recId, ts, status] of logs) {
    await db.execute(
      'INSERT INTO "Log" ("TeacherID", "AdminID", "Reason", "ActionType", "AffectedTable", "AffectedRecordID", "Timestamp", "Status") VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [tId, aId, reason, action, table, recId, ts, status]
    );
  }

  await resetPostgresSequences();
}
