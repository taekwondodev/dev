# Issue Labels

Category: `bug` or `enhancement`.

- **Readiness** (exactly one): `needs-grilling` (incomplete capture) or `ready-for-agent` (complete spec or ticket).
- **Activity** (exactly one): `parked` (default for new items, or user-parked) or `in-flight` (user explicitly starts/resumes/selects as current work).

When changing a dimension, replace its label in one update, preserve other labels, and read back the result. Strip readiness and activity labels when an issue closes (keep category labels).
