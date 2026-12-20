import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowUpDown,
  BookOpen,
  Layers,
  Pencil,
  Plus,
  Search,
  Trash2,
  Users,
} from 'lucide-react';
import { apiRequest } from '../lib/api.ts';
import type {
  AuthUser,
  Course,
  CourseSubject,
  Section,
  SectionSubject,
  Subject,
  TeacherSubjectsRow,
} from '../types.ts';
import { Modal, ReasonConfirmModal } from './Modal.tsx';

interface SectionsViewProps {
  user: AuthUser;
  onOpenStudents: (sectionId: number) => void;
  onDataChanged: () => void;
}

type AdminSubTab = 'teachers' | 'sections';

export function SectionsView({ user, onOpenStudents, onDataChanged }: SectionsViewProps) {
  const isAdmin = user.role === 'admin';
  const [adminTab, setAdminTab] = useState<AdminSubTab>('teachers');

  const [teacherRows, setTeacherRows] = useState<TeacherSubjectsRow[]>([]);
  const [sections, setSections] = useState<Section[]>([]);
  const [courses, setCourses] = useState<Course[]>([]);
  const [subjects, setSubjects] = useState<Subject[]>([]);
  const [courseSubjects, setCourseSubjects] = useState<CourseSubject[]>([]);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  // Filters
  const [teacherSearch, setTeacherSearch] = useState('');
  const [sectionSearch, setSectionSearch] = useState('');
  const [courseFilter, setCourseFilter] = useState('all');
  const [sortBy, setSortBy] = useState('SectionName');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');

  // Manage Teacher's Subjects Modal (Admin)
  const [managingTeacherId, setManagingTeacherId] = useState<number | null>(null);
  const [assignSubjectId, setAssignSubjectId] = useState<number>(0);
  const [assignSaving, setAssignSaving] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);

  // Create/Edit Section Modal (Admin)
  const [formOpen, setFormOpen] = useState(false);
  const [editingSection, setEditingSection] = useState<Section | null>(null);
  const [sectionName, setSectionName] = useState('');
  const [courseId, setCourseId] = useState<number>(1);
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Delete Section Modal (Admin)
  const [deletingSection, setDeletingSection] = useState<Section | null>(null);

  // Section Subjects Read-Only / Breakdown Modal
  const [subjectsSection, setSubjectsSection] = useState<Section | null>(null);
  const [sectionSubjects, setSectionSubjects] = useState<SectionSubject[]>([]);

  const loadTeacherSubjects = useCallback(async () => {
    const params = new URLSearchParams();
    if (teacherSearch.trim()) params.set('search', teacherSearch.trim());
    const rows = await apiRequest<TeacherSubjectsRow[]>(
      `/api/teacher-subjects?${params.toString()}`
    );
    setTeacherRows(rows);
  }, [teacherSearch]);

  const loadSections = useCallback(async () => {
    const params = new URLSearchParams({
      sortBy,
      sortDir,
      courseId: courseFilter,
    });
    if (sectionSearch.trim()) params.set('search', sectionSearch.trim());
    const rows = await apiRequest<Section[]>(`/api/sections?${params.toString()}`);
    setSections(rows);
  }, [sortBy, sortDir, courseFilter, sectionSearch]);

  const loadCatalog = useCallback(async () => {
    const [courseRows, subjRows, csRows] = await Promise.all([
      apiRequest<Course[]>('/api/courses'),
      apiRequest<Subject[]>('/api/subjects'),
      apiRequest<CourseSubject[]>('/api/course-subjects'),
    ]);
    setCourses(courseRows);
    setSubjects(subjRows);
    setCourseSubjects(csRows);
    if (subjRows.length > 0) {
      setAssignSubjectId((prev) => prev || subjRows[0].SubjectID);
    }
  }, []);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      await Promise.all([loadTeacherSubjects(), loadCatalog(), ...(isAdmin ? [loadSections()] : [])]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load data.');
    } finally {
      setLoading(false);
    }
  }, [loadTeacherSubjects, loadCatalog, loadSections, isAdmin]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  // Refresh sections when sorting/filtering on the Sections tab
  useEffect(() => {
    if (!isAdmin || adminTab !== 'sections') return;
    loadSections().catch((err) => {
      setError(err instanceof Error ? err.message : 'Failed to load sections.');
    });
  }, [isAdmin, adminTab, loadSections]);

  // Helper: map each SubjectID -> list of CourseNames linked in CourseSubject
  const courseNamesBySubject = useMemo(() => {
    const map = new Map<number, string[]>();
    for (const cs of courseSubjects) {
      const list = map.get(cs.SubjectID) ?? [];
      if (cs.CourseName && !list.includes(cs.CourseName)) {
        list.push(cs.CourseName);
      }
      map.set(cs.SubjectID, list);
    }
    return map;
  }, [courseSubjects]);

  // Helper: map each SubjectID -> current teacher Name (if assigned)
  const ownerBySubject = useMemo(() => {
    const map = new Map<number, { TeacherID: number; Name: string }>();
    for (const tr of teacherRows) {
      for (const s of tr.subjects) {
        map.set(s.SubjectID, { TeacherID: tr.TeacherID, Name: tr.Name });
      }
    }
    return map;
  }, [teacherRows]);

  const managingTeacher = useMemo(
    () => teacherRows.find((t) => t.TeacherID === managingTeacherId) ?? null,
    [teacherRows, managingTeacherId]
  );

  const openManageSubjectsModal = (teacher: TeacherSubjectsRow) => {
    setManagingTeacherId(teacher.TeacherID);
    setModalError(null);
    const firstUnassigned = subjects.find(
      (sub) => !teacher.subjects.some((ms) => ms.SubjectID === sub.SubjectID)
    );
    setAssignSubjectId(firstUnassigned?.SubjectID || subjects[0]?.SubjectID || 0);
  };

  const handleAssignSubject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!managingTeacher || !assignSubjectId) return;
    setAssignSaving(true);
    setModalError(null);
    setSuccessMsg(null);
    try {
      await apiRequest('/api/teacher-subjects', {
        method: 'POST',
        body: JSON.stringify({
          teacherId: managingTeacher.TeacherID,
          subjectId: assignSubjectId,
        }),
      });
      await Promise.all([loadTeacherSubjects(), loadSections()]);
      setSuccessMsg(`Updated subject assignment for ${managingTeacher.Name}.`);
      onDataChanged();
    } catch (err) {
      setModalError(err instanceof Error ? err.message : 'Unable to assign subject.');
    } finally {
      setAssignSaving(false);
    }
  };

  const handleUnassignSubject = async (teacherId: number, subjectId: number) => {
    setModalError(null);
    setSuccessMsg(null);
    try {
      await apiRequest('/api/teacher-subjects', {
        method: 'DELETE',
        body: JSON.stringify({ teacherId, subjectId }),
      });
      await Promise.all([loadTeacherSubjects(), loadSections()]);
      onDataChanged();
    } catch (err) {
      setModalError(err instanceof Error ? err.message : 'Unable to remove subject assignment.');
    }
  };

  const toggleSort = (col: string) => {
    if (sortBy === col) {
      setSortDir(sortDir === 'asc' ? 'desc' : 'asc');
    } else {
      setSortBy(col);
      setSortDir('asc');
    }
  };

  const openCreateSectionModal = () => {
    setEditingSection(null);
    setSectionName('');
    setCourseId(courses[0]?.CourseID || 1);
    setReason('');
    setFormError(null);
    setFormOpen(true);
  };

  const openEditSectionModal = (sec: Section) => {
    setEditingSection(sec);
    setSectionName(sec.SectionName);
    setCourseId(sec.CourseID);
    setReason('');
    setFormError(null);
    setFormOpen(true);
  };

  const handleSaveSection = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setFormError(null);
    try {
      if (editingSection) {
        await apiRequest(`/api/sections/${editingSection.SectionID}`, {
          method: 'PUT',
          body: JSON.stringify({
            sectionName,
            courseId,
            reason: reason.trim() || undefined,
          }),
        });
      } else {
        await apiRequest('/api/sections', {
          method: 'POST',
          body: JSON.stringify({
            sectionName,
            courseId,
            reason: reason.trim() || undefined,
          }),
        });
      }
      setFormOpen(false);
      await Promise.all([loadSections(), loadTeacherSubjects()]);
      onDataChanged();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to save section.');
    } finally {
      setSaving(false);
    }
  };

  const openSectionSubjectsModal = async (sec: Section) => {
    setSubjectsSection(sec);
    try {
      const rows = await apiRequest<SectionSubject[]>(
        `/api/section-subjects?sectionId=${sec.SectionID}`
      );
      setSectionSubjects(rows);
    } catch {
      setSectionSubjects([]);
    }
  };

  // ==================== TEACHER VIEW: MY SUBJECTS ====================
  if (!isAdmin) {
    const mySubjects = teacherRows[0]?.subjects ?? [];
    return (
      <div className="space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4">
          <div className="relative flex-1 max-w-sm">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={teacherSearch}
              onChange={(e) => setTeacherSearch(e.target.value)}
              placeholder="Search subject or course..."
              className="w-full rounded-lg border border-slate-300 bg-white pl-9 pr-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
            />
          </div>
          <p className="text-xs text-slate-500">
            Subjects are linked to courses automatically — you only grade and record attendance for your assigned subjects.
          </p>
        </div>

        {error && (
          <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
            {error}
          </div>
        )}

        <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
          {loading ? (
            <div className="p-6 space-y-3">
              {[1, 2, 3].map((i) => (
                <div key={i} className="h-12 rounded bg-slate-100 animate-pulse" />
              ))}
            </div>
          ) : mySubjects.length === 0 ? (
            <div className="px-6 py-12 text-center">
              <BookOpen className="mx-auto h-6 w-6 text-slate-400" />
              <p className="mt-2 text-sm font-medium text-slate-800">No subjects assigned yet</p>
              <p className="mt-1 text-xs text-slate-500">
                An administrator must assign subjects to your teaching account before you can record scores or attendance.
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                    <th className="px-5 py-3">Subject</th>
                    <th className="px-4 py-3">Courses</th>
                    <th className="px-4 py-3">Sections Taking This Subject</th>
                    <th className="px-5 py-3 text-right">Students</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {mySubjects.map((sub) => (
                    <tr key={sub.SubjectID} className="hover:bg-slate-50 transition-colors">
                      <td className="px-5 py-3.5 font-semibold text-slate-900 whitespace-nowrap">
                        {sub.SubjectName}
                      </td>
                      <td className="px-4 py-3.5 text-sm text-slate-700">
                        {sub.courses.length > 0
                          ? sub.courses.map((c) => c.CourseName).join(', ')
                          : '—'}
                      </td>
                      <td className="px-4 py-3.5">
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                          {sub.sections.map((sec) => (
                            <button
                              key={sec.SectionID}
                              type="button"
                              onClick={() => onOpenStudents(sec.SectionID)}
                              className="inline-flex items-center gap-1 text-xs font-medium text-blue-700 hover:underline whitespace-nowrap"
                            >
                              <span>{sec.SectionName}</span>
                              <span className="font-mono text-slate-400">
                                ({sec.student_count})
                              </span>
                            </button>
                          ))}
                        </div>
                      </td>
                      <td className="px-5 py-3.5 text-right font-mono tabular-nums text-slate-800">
                        {sub.studentCount}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    );
  }

  // ==================== ADMIN VIEW: TEACHERS & SUBJECTS + CLASS SECTIONS ====================
  return (
    <div className="space-y-4">
      {/* Header Switcher + Toolbar */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4">
        <div className="inline-flex items-center gap-1 rounded-lg bg-slate-100 p-1 self-start">
          <button
            type="button"
            onClick={() => setAdminTab('teachers')}
            className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
              adminTab === 'teachers'
                ? 'bg-white text-slate-900 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Teachers &amp; Subjects
          </button>
          <button
            type="button"
            onClick={() => setAdminTab('sections')}
            className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
              adminTab === 'sections'
                ? 'bg-white text-slate-900 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Class Sections
          </button>
        </div>

        {adminTab === 'teachers' ? (
          <div className="flex flex-col sm:flex-row sm:items-center gap-3 flex-1 lg:justify-end">
            <div className="relative flex-1 max-w-xs">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                value={teacherSearch}
                onChange={(e) => setTeacherSearch(e.target.value)}
                placeholder="Search teacher, subject, course..."
                className="w-full rounded-lg border border-slate-300 bg-white pl-9 pr-3 py-1.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
              />
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2 lg:justify-end">
            <div className="relative min-w-[180px] max-w-xs">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                value={sectionSearch}
                onChange={(e) => setSectionSearch(e.target.value)}
                placeholder="Search section or course..."
                className="w-full rounded-lg border border-slate-300 bg-white pl-9 pr-3 py-1.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
              />
            </div>
            <select
              value={courseFilter}
              onChange={(e) => setCourseFilter(e.target.value)}
              aria-label="Filter by course"
              className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-700 focus:border-blue-600 focus:outline-none"
            >
              <option value="all">All Courses</option>
              {courses.map((c) => (
                <option key={c.CourseID} value={c.CourseID}>
                  {c.CourseName}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={openCreateSectionModal}
              className="inline-flex items-center gap-1.5 rounded-lg bg-blue-700 px-4 py-1.5 text-sm font-medium text-white hover:bg-blue-800 whitespace-nowrap shrink-0"
            >
              <Plus className="h-4 w-4" />
              <span>Add Section</span>
            </button>
          </div>
        )}
      </div>

      {successMsg && (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-xs font-medium text-emerald-800">
          {successMsg}
        </div>
      )}

      {error && (
        <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          {error}
        </div>
      )}

      {/* TAB 1: TEACHERS & MANAGED SUBJECTS */}
      {adminTab === 'teachers' && (
        <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
          {loading ? (
            <div className="p-6 space-y-3">
              {[1, 2, 3, 4].map((i) => (
                <div key={i} className="h-14 rounded bg-slate-100 animate-pulse" />
              ))}
            </div>
          ) : teacherRows.length === 0 ? (
            <div className="px-6 py-12 text-center">
              <p className="text-sm font-medium text-slate-800">No teachers match your search</p>
              <p className="mt-1 text-xs text-slate-500">
                Add faculty accounts under Catalog &amp; Faculty, then assign their managed subjects here.
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                    <th className="px-5 py-3">Teacher</th>
                    <th className="px-4 py-3">Managed Subjects &amp; Linked Courses</th>
                    <th className="px-4 py-3 text-right">Subjects</th>
                    <th className="px-4 py-3 text-right">Courses</th>
                    <th className="px-4 py-3 text-right">Students</th>
                    <th className="px-5 py-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {teacherRows.map((tr) => (
                    <tr key={tr.TeacherID} className="transition-colors hover:bg-slate-50 align-top">
                      <td className="px-5 py-3.5 whitespace-nowrap">
                        <div className="font-semibold text-slate-900">{tr.Name}</div>
                        <div className="text-xs text-slate-500">{tr.Email}</div>
                      </td>
                      <td className="px-4 py-3.5">
                        {tr.subjects.length === 0 ? (
                          <span className="text-xs text-slate-400">No subjects assigned</span>
                        ) : (
                          <div className="space-y-1.5">
                            {tr.subjects.map((sub) => (
                              <div key={sub.SubjectID} className="text-xs leading-snug">
                                <span className="font-medium text-slate-900">{sub.SubjectName}</span>
                                <span className="text-slate-400 mx-1.5">→</span>
                                <span className="text-slate-600">
                                  {sub.courses.length > 0
                                    ? sub.courses.map((c) => c.CourseName).join(', ')
                                    : 'No linked courses'}
                                </span>
                              </div>
                            ))}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3.5 text-right font-mono tabular-nums text-slate-800">
                        {tr.subjects.length}
                      </td>
                      <td className="px-4 py-3.5 text-right font-mono tabular-nums text-slate-700">
                        {tr.courseCount}
                      </td>
                      <td className="px-4 py-3.5 text-right font-mono tabular-nums text-slate-800">
                        {tr.studentCount}
                      </td>
                      <td className="px-5 py-3.5 text-right whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => openManageSubjectsModal(tr)}
                          className="inline-flex items-center gap-1 rounded-md px-2.5 py-1.5 text-xs font-medium text-blue-700 hover:bg-blue-50"
                        >
                          <BookOpen className="h-3.5 w-3.5" />
                          <span>Manage Subjects</span>
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* TAB 2: CLASS SECTIONS (SECONDARY ADMIN MANAGEMENT) */}
      {adminTab === 'sections' && (
        <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
          {sections.length === 0 ? (
            <div className="px-6 py-12 text-center">
              <Layers className="mx-auto h-6 w-6 text-slate-400" />
              <p className="mt-2 text-sm font-medium text-slate-800">No sections match your view</p>
              <p className="mt-1 text-xs text-slate-500">
                Create a section under a course — it automatically inherits the assigned teacher for each course subject.
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                    <th className="px-5 py-3">
                      <button
                        type="button"
                        onClick={() => toggleSort('SectionName')}
                        className="inline-flex items-center gap-1 hover:text-slate-800"
                      >
                        <span>Section</span>
                        <ArrowUpDown className="h-3 w-3" />
                      </button>
                    </th>
                    <th className="px-4 py-3">
                      <button
                        type="button"
                        onClick={() => toggleSort('CourseName')}
                        className="inline-flex items-center gap-1 hover:text-slate-800"
                      >
                        <span>Course</span>
                        <ArrowUpDown className="h-3 w-3" />
                      </button>
                    </th>
                    <th className="px-4 py-3">Subject Teachers</th>
                    <th className="px-4 py-3 text-right">
                      <button
                        type="button"
                        onClick={() => toggleSort('student_count')}
                        className="inline-flex items-center gap-1 hover:text-slate-800"
                      >
                        <span>Students</span>
                        <ArrowUpDown className="h-3 w-3" />
                      </button>
                    </th>
                    <th className="px-4 py-3 text-right">Subjects</th>
                    <th className="px-5 py-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {sections.map((sec) => (
                    <tr key={sec.SectionID} className="transition-colors hover:bg-slate-50">
                      <td className="px-5 py-3 font-semibold text-slate-900 whitespace-nowrap">
                        {sec.SectionName}
                      </td>
                      <td className="px-4 py-3 text-sm text-slate-700">{sec.CourseName}</td>
                      <td className="px-4 py-3 text-xs text-slate-600">
                        {sec.teacher_names || 'Unassigned'}
                      </td>
                      <td className="px-4 py-3 text-right font-mono tabular-nums text-slate-800">
                        {sec.student_count ?? 0}
                      </td>
                      <td className="px-4 py-3 text-right font-mono tabular-nums text-slate-600">
                        {sec.subject_count ?? 0}
                      </td>
                      <td className="px-5 py-3">
                        <div className="flex items-center justify-end gap-1">
                          <button
                            type="button"
                            onClick={() => onOpenStudents(sec.SectionID)}
                            className="inline-flex items-center gap-1 rounded-md px-2.5 py-1.5 text-xs font-medium text-blue-700 hover:bg-blue-50 whitespace-nowrap"
                          >
                            <Users className="h-3.5 w-3.5" />
                            <span>Students</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => openSectionSubjectsModal(sec)}
                            className="inline-flex items-center gap-1 rounded-md px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 whitespace-nowrap"
                          >
                            <BookOpen className="h-3.5 w-3.5" />
                            <span>Subjects</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => openEditSectionModal(sec)}
                            aria-label={`Edit ${sec.SectionName}`}
                            className="rounded-md p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900"
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => setDeletingSection(sec)}
                            aria-label={`Delete ${sec.SectionName}`}
                            className="rounded-md p-1.5 text-slate-500 hover:bg-red-50 hover:text-red-700"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Manage Teacher's Subjects Modal (Admin) */}
      <Modal
        open={Boolean(managingTeacher)}
        onClose={() => setManagingTeacherId(null)}
        title={managingTeacher ? `Subjects · ${managingTeacher.Name}` : 'Manage Subjects'}
        subtitle="Assign subjects directly to this teacher. Linked courses and sections update automatically."
        maxWidth="lg"
      >
        {managingTeacher && (
          <div className="space-y-5">
            {managingTeacher.subjects.length === 0 ? (
              <p className="text-sm text-slate-500">
                No subjects assigned to {managingTeacher.Name} yet.
              </p>
            ) : (
              <div className="divide-y divide-slate-100 rounded-lg border border-slate-200">
                {managingTeacher.subjects.map((sub) => (
                  <div
                    key={sub.SubjectID}
                    className="flex items-start justify-between gap-4 px-4 py-3 text-sm"
                  >
                    <div>
                      <div className="font-medium text-slate-900">{sub.SubjectName}</div>
                      <div className="mt-0.5 text-xs text-slate-500">
                        Courses:{' '}
                        {sub.courses.length > 0
                          ? sub.courses.map((c) => c.CourseName).join(', ')
                          : 'None'}
                        {' · '}
                        Sections: {sub.sections.map((s) => s.SectionName).join(', ')}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleUnassignSubject(managingTeacher.TeacherID, sub.SubjectID)}
                      className="rounded-md px-2 py-1 text-xs font-medium text-red-700 hover:bg-red-50 shrink-0"
                    >
                      Remove
                    </button>
                  </div>
                ))}
              </div>
            )}

            <form onSubmit={handleAssignSubject} className="border-t border-slate-200 pt-4 space-y-3">
              <h3 className="text-sm font-semibold text-slate-900">Assign Subject</h3>
              <p className="text-xs text-slate-500">
                Assigning a subject gives this teacher ownership of it across every course and section taking that subject.
              </p>
              <select
                value={assignSubjectId}
                onChange={(e) => setAssignSubjectId(Number(e.target.value))}
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
              >
                {subjects.map((sub) => {
                  const linked = courseNamesBySubject.get(sub.SubjectID) ?? [];
                  const owner = ownerBySubject.get(sub.SubjectID);
                  const courseText = linked.length > 0 ? linked.join(', ') : 'no course linked';
                  const ownerText = owner
                    ? owner.TeacherID === managingTeacher.TeacherID
                      ? ' — already assigned'
                      : ` — currently ${owner.Name}`
                    : '';
                  return (
                    <option key={sub.SubjectID} value={sub.SubjectID}>
                      {sub.SubjectName} ({courseText}){ownerText}
                    </option>
                  );
                })}
              </select>

              {modalError && (
                <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
                  {modalError}
                </div>
              )}

              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setManagingTeacherId(null)}
                  className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
                >
                  Done
                </button>
                <button
                  type="submit"
                  disabled={assignSaving || !assignSubjectId}
                  className="rounded-lg bg-slate-900 px-4 py-2 text-xs font-medium text-white hover:bg-slate-800 disabled:opacity-60"
                >
                  {assignSaving ? 'Assigning...' : 'Assign Subject'}
                </button>
              </div>
            </form>
          </div>
        )}
      </Modal>

      {/* Add / Edit Section Modal (Admin) */}
      <Modal
        open={formOpen}
        onClose={() => setFormOpen(false)}
        title={editingSection ? `Edit Section ${editingSection.SectionName}` : 'Add New Section'}
        subtitle="Sections inherit each course subject's assigned teacher automatically."
      >
        <form onSubmit={handleSaveSection} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label htmlFor="sec-name" className="block text-sm font-medium text-slate-700">
                Section Code / Name
              </label>
              <input
                id="sec-name"
                type="text"
                required
                value={sectionName}
                onChange={(e) => setSectionName(e.target.value)}
                placeholder="e.g., IT2R3"
                className="mt-1.5 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
              />
            </div>

            <div>
              <label htmlFor="sec-course" className="block text-sm font-medium text-slate-700">
                Course Program
              </label>
              <select
                id="sec-course"
                value={courseId}
                onChange={(e) => setCourseId(Number(e.target.value))}
                className="mt-1.5 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
              >
                {courses.map((c) => (
                  <option key={c.CourseID} value={c.CourseID}>
                    {c.CourseName}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div>
            <label htmlFor="sec-reason" className="block text-sm font-medium text-slate-700">
              Audit Note <span className="text-slate-400 font-normal">(optional)</span>
            </label>
            <input
              id="sec-reason"
              type="text"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder={
                editingSection
                  ? 'e.g., Adjusted section program mapping'
                  : 'e.g., New section opened for cohort'
              }
              className="mt-1.5 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-900 focus:border-blue-600 focus:outline-none"
            />
          </div>

          {formError && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
              {formError}
            </div>
          )}

          <div className="flex items-center justify-end gap-3 pt-2">
            <button
              type="button"
              onClick={() => setFormOpen(false)}
              className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="rounded-lg bg-blue-700 px-4 py-2 text-sm font-medium text-white hover:bg-blue-800 disabled:opacity-60"
            >
              {saving ? 'Saving...' : editingSection ? 'Save Changes' : 'Create Section'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Section Subjects Breakdown Modal (read-only view showing inherited Subject -> Teacher) */}
      <Modal
        open={Boolean(subjectsSection)}
        onClose={() => setSubjectsSection(null)}
        title={subjectsSection ? `Subjects · ${subjectsSection.SectionName}` : 'Section Subjects'}
        subtitle="Each subject is handled by the teacher assigned in Teachers & Subjects."
        maxWidth="lg"
      >
        {sectionSubjects.length === 0 ? (
          <p className="text-sm text-slate-500">
            No subjects assigned yet. Map subjects to this course under Catalog &amp; Faculty and assign teachers under Teachers &amp; Subjects.
          </p>
        ) : (
          <div className="divide-y divide-slate-100 rounded-lg border border-slate-200">
            {sectionSubjects.map((ss) => (
              <div
                key={ss.SectionSubjectID}
                className="flex items-center justify-between gap-4 px-4 py-3 text-sm"
              >
                <div className="font-medium text-slate-900">{ss.SubjectName}</div>
                <div className="text-xs text-slate-600">{ss.TeacherName || 'Unassigned'}</div>
              </div>
            ))}
          </div>
        )}
      </Modal>

      {/* Delete Section Modal */}
      <ReasonConfirmModal
        open={Boolean(deletingSection)}
        onClose={() => setDeletingSection(null)}
        title={`Delete Section ${deletingSection?.SectionName ?? ''}`}
        description="Deleting a section permanently removes it once no active students remain and records a flagged entry in the audit log."
        confirmLabel="Submit Section Deletion"
        onConfirm={async (deleteReason) => {
          if (!deletingSection) return;
          await apiRequest(`/api/sections/${deletingSection.SectionID}`, {
            method: 'DELETE',
            body: JSON.stringify({ reason: deleteReason }),
          });
          await Promise.all([loadSections(), loadTeacherSubjects()]);
          onDataChanged();
        }}
      />
    </div>
  );
}
