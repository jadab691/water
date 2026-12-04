# Existing API cloud migration coverage

The frontend migration uses the existing `apiClient` and documented routes.
It does not call `/api/sync/bootstrap` or treat the in-memory API cache as
persistent storage. `forceRefresh: true` bypasses cached responses; failed
forced requests are not served from stale cache.

The configured backend origin is `https://smart-hydrate.vercel.app` in
`utils/constants.ts`.

## What is imported

- `GET /api/users/profile?clerkUserId=...`: profile fields and documented
  reminder/theme/notification settings, when returned.
- `GET /api/users/cups?clerkUserId=...`: cups with stable backend IDs.
- `GET /api/users/water-logs?clerkUserId=...&date=YYYY-MM-DD&limit=500`:
  fetched once per day starting at Clerk account creation date and proceeding
  through the migration's saved end date. Each page/date is committed with its
  SQLite checkpoint. Exactly 500 returned rows is treated as possibly
  truncated and stops migration without advancing that day.
- `GET /api/users/daily-stats?clerkUserId=...`: available daily statistics,
  documented as today only.
- `GET /api/users/weekly-stats?clerkUserId=...`: available week snapshot,
  stored as returned; it is not treated as full historical statistics.
- `GET /api/users/achievements?clerkUserId=...`: achievement rows stored
  locally and merged with offline-calculated streak achievements. The backend
  guide notes that this GET may calculate/update achievements.

Water records and cups preserve source IDs in SQLite. Generic statistics,
settings, weekly snapshots, and achievements are stored as per-user JSON rows
with stable IDs in `cloud_data`. Historical daily totals are reconstructed
from successfully imported logs when no endpoint-provided statistic exists.
Local changes are not deleted; conflicts retain a newer local edit.

## Coverage limits

- The API guide does not provide a backend earliest-water-record date or
  complete-history count. The client uses Clerk `createdAt` as its scan start,
  but the backend does not verify that this is the earliest stored record.
  Migration therefore remains **incomplete** and does not report completion.
- The log endpoint is date-scoped, capped at 500, and has no documented
  pagination. A day returning 500 rows pauses migration to avoid silent loss.
- The documented daily-stat endpoint is current-day only; weekly statistics
  cover one week only.
- No confirmed read routes are documented for goals, separate streak rows,
  quick-add presets, AI history, or dedicated reminders/settings collections.
  Such data is not claimed as imported.
- The checked-in `apiClient` convention supplies `clerkUserId` as a query
  parameter and does not attach a Clerk token. The frontend follows that
  existing convention rather than inventing an auth header. Backend
  authorization behavior cannot be confirmed without backend source.
- No account/session credentials are stored in SQLite. No actual user's
  migration or offline device restart has been verified from this workspace.
