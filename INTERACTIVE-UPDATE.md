# UMaT Smart Attendance – Interactive Update

## Added in this version

- Dropdown selections for programme, year of study, department, administrative unit, campus venue, course, device, session duration and attendance actions.
- Multi-select student enrolment for a course, replacing manual index-number entry.
- Dropdown-based manual attendance marking from the absent-student list.
- First-login onboarding for all three roles: student, lecturer and administrator.
- Student dashboard additions: course progress, next class, live attendance notice, history filters, CSV export and attendance guide.
- SQLite migrations for student onboarding and preference fields. Existing databases are migrated additively.

## Notes

- The programme and department dropdown values are editable starter choices, not a verified official UMaT programme catalogue. Confirm the current official list before production use.
- Email notifications are a saved preference only; an email delivery service must be configured separately before emails can be sent.
- Existing attendance APIs, ESP32 device routes, fingerprint/keypad recording and role-based access are retained.

## Administrative and attendance integrity update

- Administrators can edit student profiles, lecturer/staff profiles, courses and devices from their management pages.
- Removing a student, lecturer, course or device deactivates the record instead of physically deleting it. Historical sessions, enrolments and attendance remain available. Deactivated users and devices can no longer authenticate.
- Administrative edits and deactivations, session creation, manual attendance and excused-absence decisions are written to `audit_log`.
- Lecturers enrol students in the course roster before class. Fingerprint registration only maps a sensor slot to an existing student; it never enrols the student in a course.
- A normal session accepts students enrolled in its single course. A joint session must explicitly list the additional courses. The API checks roster membership for both device scans and lecturer-entered attendance.
- An excused absence is stored separately with a reason, staff account and timestamp. It is reported as `excused`, not `present`; the original scan record is retained.
- Existing databases are upgraded through additive startup migrations. Back up `attendance.db` before deploying an update.
