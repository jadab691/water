import {
  openDatabaseAsync,
  type SQLiteDatabase,
} from "expo-sqlite";
import {
  getCurrentWeekBounds,
  getLocalDayBounds,
  type WaterLogRecord,
} from "@/utils/offlineLogic";
import {
  CLOUD_COLLECTIONS,
  CLOUD_MIGRATION_VERSION,
  type CloudBootstrapData,
  type CloudCollection,
  type CloudCounts,
  type CloudRecord,
  type ExistingApiMigrationCategory,
  type ExistingApiMigrationProgress,
} from "@/utils/cloudMigrationTypes";

export type LocalCup = {
  id: number;
  name: string;
  volume: number;
  unit: string;
};

export type LocalProfile = {
  fullName?: string | null;
  email?: string | null;
  gender: string | null;
  weightKg: number | null;
  dailyGoalMl: number;
};

export type CloudMigrationState = {
  status:
    | "pending"
    | "in_progress"
    | "ready_to_complete"
    | "completed"
    | "failed";
  cursor: string | null;
  error: string | null;
};

type CupRow = {
  id: number;
  name: string;
  volume_ml: number;
  unit: string;
};

const DATABASE_NAME = "smart-hydrate.db";
const DEFAULT_CUPS = [
  { name: "Glass", volumeMl: 250 },
  { name: "Bottle", volumeMl: 500 },
];
const EMPTY_COUNTS: CloudCounts = {
  profile: 0,
  water_intake_logs: 0,
  daily_statistics: 0,
  badges: 0,
  user_badges: 0,
  streaks: 0,
  quick_add_presets: 0,
  cups: 0,
  goals: 0,
  ai_interactions: 0,
  reminders: 0,
  settings: 0,
};

let databasePromise: Promise<SQLiteDatabase> | null = null;

const assertUserId = (clerkUserId: string) => {
  if (!clerkUserId.trim()) {
    throw new Error("A Clerk user ID is required for local data access.");
  }
};

const getDatabase = (): Promise<SQLiteDatabase> => {
  if (!databasePromise) {
    databasePromise = openDatabaseAsync(DATABASE_NAME)
      .then(async (database) => {
        await database.execAsync(`
          PRAGMA foreign_keys = ON;
          CREATE TABLE IF NOT EXISTS user_profiles (
            clerk_user_id TEXT PRIMARY KEY NOT NULL,
            full_name TEXT,
            email TEXT,
            gender TEXT,
            weight_kg REAL,
            daily_goal_ml INTEGER NOT NULL DEFAULT 2000
              CHECK (daily_goal_ml > 0),
            cups_seeded INTEGER NOT NULL DEFAULT 0
              CHECK (cups_seeded IN (0, 1)),
            local_updated_at TEXT,
            cloud_updated_at TEXT
          );
          CREATE TABLE IF NOT EXISTS cups (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            clerk_user_id TEXT NOT NULL,
            name TEXT NOT NULL,
            volume_ml INTEGER NOT NULL CHECK (volume_ml > 0),
            unit TEXT NOT NULL DEFAULT 'ml',
            source_cloud_id TEXT,
            local_updated_at TEXT,
            cloud_updated_at TEXT,
            FOREIGN KEY (clerk_user_id)
              REFERENCES user_profiles (clerk_user_id) ON DELETE CASCADE
          );
          CREATE INDEX IF NOT EXISTS cups_user_idx
            ON cups (clerk_user_id, id);
          CREATE TABLE IF NOT EXISTS water_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            clerk_user_id TEXT NOT NULL,
            amount_ml INTEGER NOT NULL CHECK (amount_ml > 0),
            logged_at TEXT NOT NULL,
            notes TEXT NOT NULL DEFAULT '',
            source_cloud_id TEXT,
            local_updated_at TEXT,
            cloud_updated_at TEXT,
            FOREIGN KEY (clerk_user_id)
              REFERENCES user_profiles (clerk_user_id) ON DELETE CASCADE
          );
          CREATE INDEX IF NOT EXISTS water_logs_user_time_idx
            ON water_logs (clerk_user_id, logged_at);
          CREATE TABLE IF NOT EXISTS cloud_migrations (
            clerk_user_id TEXT PRIMARY KEY NOT NULL,
            migration_version INTEGER NOT NULL,
            status TEXT NOT NULL CHECK (
              status IN (
                'pending', 'in_progress', 'ready_to_complete',
                'completed', 'failed'
              )
            ),
            next_cursor TEXT,
            totals_json TEXT,
            processed_json TEXT NOT NULL,
            error TEXT,
            updated_at TEXT NOT NULL,
            FOREIGN KEY (clerk_user_id)
              REFERENCES user_profiles (clerk_user_id) ON DELETE CASCADE
          );
          CREATE TABLE IF NOT EXISTS cloud_data (
            clerk_user_id TEXT NOT NULL,
            entity_type TEXT NOT NULL,
            source_id TEXT NOT NULL,
            cloud_updated_at TEXT,
            local_updated_at TEXT,
            payload_json TEXT NOT NULL,
            PRIMARY KEY (clerk_user_id, entity_type, source_id),
            FOREIGN KEY (clerk_user_id)
              REFERENCES user_profiles (clerk_user_id) ON DELETE CASCADE
          );
          CREATE TABLE IF NOT EXISTS cloud_tombstones (
            clerk_user_id TEXT NOT NULL,
            entity_type TEXT NOT NULL,
            source_id TEXT NOT NULL,
            deleted_at TEXT NOT NULL,
            PRIMARY KEY (clerk_user_id, entity_type, source_id),
            FOREIGN KEY (clerk_user_id)
              REFERENCES user_profiles (clerk_user_id) ON DELETE CASCADE
          );
        `);
        const ensureColumn = async (table: string, column: string, definition: string) => {
          const columns = await database.getAllAsync<{ name: string }>(
            `PRAGMA table_info(${table})`,
          );
          if (!columns.some((entry) => entry.name === column)) {
            await database.execAsync(
              `ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`,
            );
          }
        };
        for (const [table, column, definition] of [
          ["user_profiles", "full_name", "TEXT"],
          ["user_profiles", "email", "TEXT"],
          ["user_profiles", "local_updated_at", "TEXT"],
          ["user_profiles", "cloud_updated_at", "TEXT"],
          ["cups", "source_cloud_id", "TEXT"],
          ["cups", "local_updated_at", "TEXT"],
          ["cups", "cloud_updated_at", "TEXT"],
          ["water_logs", "source_cloud_id", "TEXT"],
          ["water_logs", "local_updated_at", "TEXT"],
          ["water_logs", "cloud_updated_at", "TEXT"],
        ]) {
          await ensureColumn(table, column, definition);
        }
        await database.execAsync(`
          CREATE UNIQUE INDEX IF NOT EXISTS cups_cloud_source_idx
            ON cups (clerk_user_id, source_cloud_id);
          CREATE UNIQUE INDEX IF NOT EXISTS water_logs_cloud_source_idx
            ON water_logs (clerk_user_id, source_cloud_id);
          PRAGMA user_version = 2;
        `);
        return database;
      })
      .catch((error: unknown) => {
        databasePromise = null;
        throw error;
      });
  }
  return databasePromise;
};

export const initializeLocalUser = async (
  clerkUserId: string,
  fullName?: string,
  email?: string,
) => {
  assertUserId(clerkUserId);
  const database = await getDatabase();

  await database.withExclusiveTransactionAsync(async (transaction) => {
    await transaction.runAsync(
      `INSERT OR IGNORE INTO user_profiles (clerk_user_id, full_name, email)
       VALUES (?, ?, ?)`,
      clerkUserId,
      fullName?.trim() || null,
      email?.trim() || null,
    );
    await transaction.runAsync(
      `INSERT OR IGNORE INTO cloud_migrations (
         clerk_user_id, migration_version, status, next_cursor,
         totals_json, processed_json, error, updated_at
       ) VALUES (?, ?, 'pending', NULL, NULL, ?, NULL, ?)`,
      clerkUserId,
      CLOUD_MIGRATION_VERSION,
      JSON.stringify(EMPTY_COUNTS),
      new Date().toISOString(),
    );

    if (fullName?.trim() || email?.trim()) {
      await transaction.runAsync(
        `UPDATE user_profiles SET full_name = COALESCE(full_name, ?),
           email = COALESCE(email, ?)
         WHERE clerk_user_id = ?`,
        fullName?.trim() || null,
        email?.trim() || null,
        clerkUserId,
      );
    }

    const profile = await transaction.getFirstAsync<{ cups_seeded: number }>(
      `SELECT cups_seeded FROM user_profiles WHERE clerk_user_id = ?`,
      clerkUserId,
    );

    if (!profile) {
      throw new Error("Could not initialize the local user profile.");
    }

    if (profile.cups_seeded === 0) {
      for (const cup of DEFAULT_CUPS) {
        await transaction.runAsync(
          `INSERT INTO cups (clerk_user_id, name, volume_ml, unit)
           VALUES (?, ?, ?, 'ml')`,
          clerkUserId,
          cup.name,
          cup.volumeMl,
        );
      }

      await transaction.runAsync(
        `UPDATE user_profiles SET cups_seeded = 1
         WHERE clerk_user_id = ?`,
        clerkUserId,
      );
    }
  });

  const initializedProfile = await database.getFirstAsync<{
    clerk_user_id: string;
  }>(
    "SELECT clerk_user_id FROM user_profiles WHERE clerk_user_id = ?",
    clerkUserId,
  );
  if (!initializedProfile) {
    throw new Error("Could not verify the migrated local user profile.");
  }
};

const countsMatch = (left: CloudCounts, right: CloudCounts) =>
  [...CLOUD_COLLECTIONS, "profile" as const].every(
    (collection) => left[collection] === right[collection],
  );

const parseCounts = (json: string): CloudCounts => {
  const parsed: unknown = JSON.parse(json);
  if (!parsed || typeof parsed !== "object") {
    throw new Error("Saved cloud migration progress is corrupted.");
  }
  const counts = parsed as Partial<CloudCounts>;
  const result = { ...EMPTY_COUNTS };
  for (const collection of [...CLOUD_COLLECTIONS, "profile" as const]) {
    const count = counts[collection];
    if (!Number.isInteger(count) || Number(count) < 0) {
      throw new Error("Saved cloud migration counts are corrupted.");
    }
    result[collection] = Number(count);
  }
  return result;
};

const sourceId = (record: CloudRecord) => String(record.id);

const shouldImportCloudVersion = (
  localUpdatedAt: string | null,
  existingCloudUpdatedAt: string | null,
  incomingCloudUpdatedAt: string | null,
) => {
  const comparisonTimestamp = localUpdatedAt ?? existingCloudUpdatedAt;
  if (!comparisonTimestamp) return true;
  if (!incomingCloudUpdatedAt) return false;
  return Date.parse(incomingCloudUpdatedAt) > Date.parse(comparisonTimestamp);
};

export const getCloudMigrationState = async (
  clerkUserId: string,
): Promise<CloudMigrationState> => {
  assertUserId(clerkUserId);
  const database = await getDatabase();
  const row = await database.getFirstAsync<{
    migration_version: number;
    status: CloudMigrationState["status"];
    next_cursor: string | null;
    error: string | null;
  }>(
    `SELECT migration_version, status, next_cursor, error
     FROM cloud_migrations WHERE clerk_user_id = ?`,
    clerkUserId,
  );
  if (!row) {
    throw new Error("Cloud migration state is not initialized for this user.");
  }

  if (row.migration_version !== CLOUD_MIGRATION_VERSION) {
    await database.runAsync(
      `UPDATE cloud_migrations
       SET migration_version = ?, status = 'pending', next_cursor = NULL,
           totals_json = NULL, processed_json = ?, error = NULL, updated_at = ?
       WHERE clerk_user_id = ?`,
      CLOUD_MIGRATION_VERSION,
      JSON.stringify(EMPTY_COUNTS),
      new Date().toISOString(),
      clerkUserId,
    );
    return { status: "pending", cursor: null, error: null };
  }

  return {
    status: row.status,
    cursor: row.next_cursor,
    error: row.error,
  };
};

export const markCloudMigrationFailed = async (
  clerkUserId: string,
  error: string,
) => {
  assertUserId(clerkUserId);
  const database = await getDatabase();
  await database.runAsync(
    `UPDATE cloud_migrations
     SET status = CASE
           WHEN status = 'ready_to_complete' THEN 'ready_to_complete'
           ELSE 'failed'
         END,
         error = ?, updated_at = ?
     WHERE clerk_user_id = ?`,
    error.slice(0, 1000),
    new Date().toISOString(),
    clerkUserId,
  );
};

type ApiMigrationMetadata = {
  startDate: string | null;
  endDate: string;
  completedCategories: ExistingApiMigrationCategory[];
};

const existingApiMigrationCategories: ExistingApiMigrationCategory[] = [
  "profile",
  "cups",
  "daily_statistics",
  "weekly_statistics",
  "achievements",
];

const isDateKey = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value);

const readApiMigrationMetadata = (
  value: string | null,
): ApiMigrationMetadata | null => {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (
      !parsed ||
      typeof parsed !== "object" ||
      !("startDate" in parsed) ||
      !("endDate" in parsed) ||
      !("completedCategories" in parsed)
    ) {
      return null;
    }
    const metadata = parsed as ApiMigrationMetadata;
    if (
      !(metadata.startDate === null || isDateKey(metadata.startDate)) ||
      !isDateKey(metadata.endDate) ||
      !Array.isArray(metadata.completedCategories) ||
      metadata.completedCategories.some(
        (category) => !existingApiMigrationCategories.includes(category),
      )
    ) {
      return null;
    }
    return metadata;
  } catch {
    return null;
  }
};

const saveApiMigrationCheckpoint = async (
  transaction: import("expo-sqlite").SQLiteDatabase,
  clerkUserId: string,
  metadata: ApiMigrationMetadata,
  nextDate: string | null,
  status: CloudMigrationState["status"],
  error: string | null = null,
) => {
  await transaction.runAsync(
    `UPDATE cloud_migrations
     SET migration_version = ?, status = ?, next_cursor = ?, totals_json = ?,
         error = ?, updated_at = ?
     WHERE clerk_user_id = ?`,
    CLOUD_MIGRATION_VERSION,
    status,
    nextDate,
    JSON.stringify(metadata),
    error,
    new Date().toISOString(),
    clerkUserId,
  );
};

export const beginExistingApiMigration = async (
  clerkUserId: string,
  startDate: string | null,
  endDate: string,
): Promise<ExistingApiMigrationProgress> => {
  assertUserId(clerkUserId);
  if (
    (startDate !== null && !isDateKey(startDate)) ||
    !isDateKey(endDate) ||
    (startDate !== null && startDate > endDate)
  ) {
    throw new Error("A valid cloud migration date range is required.");
  }
  const database = await getDatabase();
  await database.withExclusiveTransactionAsync(async (transaction) => {
    const row = await transaction.getFirstAsync<{
      migration_version: number;
      status: CloudMigrationState["status"];
      next_cursor: string | null;
      totals_json: string | null;
    }>(
      `SELECT migration_version, status, next_cursor, totals_json
       FROM cloud_migrations WHERE clerk_user_id = ?`,
      clerkUserId,
    );
    if (!row) throw new Error("Cloud migration state is not initialized.");
    if (row.status === "completed") return;

    let metadata =
      row.migration_version === CLOUD_MIGRATION_VERSION
        ? readApiMigrationMetadata(row.totals_json)
        : null;
    let nextDate = row.next_cursor;
    if (!metadata) {
      metadata = {
        startDate,
        endDate,
        completedCategories: [],
      };
      nextDate = startDate;
    }
    await saveApiMigrationCheckpoint(
      transaction,
      clerkUserId,
      metadata,
      nextDate,
      "in_progress",
    );
  });
  return getExistingApiMigrationProgress(clerkUserId);
};

export const getExistingApiMigrationProgress = async (
  clerkUserId: string,
): Promise<ExistingApiMigrationProgress> => {
  assertUserId(clerkUserId);
  const database = await getDatabase();
  const row = await database.getFirstAsync<{
    migration_version: number;
    status: CloudMigrationState["status"];
    next_cursor: string | null;
    totals_json: string | null;
    error: string | null;
  }>(
    `SELECT migration_version, status, next_cursor, totals_json, error
     FROM cloud_migrations WHERE clerk_user_id = ?`,
    clerkUserId,
  );
  if (!row) throw new Error("Cloud migration state is not initialized.");
  const metadata =
    row.migration_version === CLOUD_MIGRATION_VERSION
      ? readApiMigrationMetadata(row.totals_json)
      : null;
  const counts = await database.getFirstAsync<{
    logs: number;
    cups: number;
    daily_statistics: number;
    weekly_statistics: number;
    achievements: number;
  }>(
    `SELECT
       (SELECT COUNT(*) FROM water_logs
        WHERE clerk_user_id = ? AND source_cloud_id IS NOT NULL) AS logs,
       (SELECT COUNT(*) FROM cups
        WHERE clerk_user_id = ? AND source_cloud_id IS NOT NULL) AS cups,
       (SELECT COUNT(*) FROM cloud_data
        WHERE clerk_user_id = ? AND entity_type = 'daily_statistics') AS daily_statistics,
       (SELECT COUNT(*) FROM cloud_data
        WHERE clerk_user_id = ? AND entity_type = 'weekly_statistics') AS weekly_statistics,
       (SELECT COUNT(*) FROM cloud_data
        WHERE clerk_user_id = ? AND entity_type = 'achievements') AS achievements`,
    clerkUserId,
    clerkUserId,
    clerkUserId,
    clerkUserId,
    clerkUserId,
  );
  return {
    status:
      row.migration_version === CLOUD_MIGRATION_VERSION
        ? row.status
        : "pending",
    nextDate: row.next_cursor,
    startDate: metadata?.startDate ?? null,
    endDate: metadata?.endDate ?? null,
    completedCategories: metadata?.completedCategories ?? [],
    importedWaterLogs: counts?.logs ?? 0,
    importedCups: counts?.cups ?? 0,
    importedDailyStatistics: counts?.daily_statistics ?? 0,
    importedWeeklyStatistics: counts?.weekly_statistics ?? 0,
    importedAchievements: counts?.achievements ?? 0,
    error: row.error,
  };
};

const saveCloudPayload = async (
  transaction: import("expo-sqlite").SQLiteDatabase,
  clerkUserId: string,
  entityType: string,
  record: CloudRecord,
) => {
  const id = sourceId(record);
  const cloudUpdatedAt =
    typeof record.updated_at === "string" ? record.updated_at : null;
  const local = await transaction.getFirstAsync<{
    local_updated_at: string | null;
    cloud_updated_at: string | null;
  }>(
    `SELECT local_updated_at, cloud_updated_at FROM cloud_data
     WHERE clerk_user_id = ? AND entity_type = ? AND source_id = ?`,
    clerkUserId,
    entityType,
    id,
  );
  if (
    local &&
    !shouldImportCloudVersion(
      local.local_updated_at,
      local.cloud_updated_at,
      cloudUpdatedAt,
    )
  ) {
    return;
  }
  await transaction.runAsync(
    `INSERT INTO cloud_data (
       clerk_user_id, entity_type, source_id, cloud_updated_at,
       local_updated_at, payload_json
     ) VALUES (?, ?, ?, ?, NULL, ?)
     ON CONFLICT(clerk_user_id, entity_type, source_id) DO UPDATE SET
       cloud_updated_at = excluded.cloud_updated_at,
       payload_json = excluded.payload_json
     WHERE cloud_data.local_updated_at IS NULL
        OR excluded.cloud_updated_at > cloud_data.local_updated_at`,
    clerkUserId,
    entityType,
    id,
    cloudUpdatedAt,
    JSON.stringify(record),
  );
};

export const applyExistingApiProfile = async (
  clerkUserId: string,
  profile: {
    name: string | null;
    email: string | null;
    gender: string | null;
    weight: number | null;
    dailyGoalMl: number;
    updatedAt: string | null;
  },
  settings: CloudRecord[],
) => {
  assertUserId(clerkUserId);
  const database = await getDatabase();
  await database.withExclusiveTransactionAsync(async (transaction) => {
    const state = await transaction.getFirstAsync<{
      migration_version: number;
      next_cursor: string | null;
      totals_json: string | null;
    }>(
      `SELECT migration_version, next_cursor, totals_json
       FROM cloud_migrations WHERE clerk_user_id = ?`,
      clerkUserId,
    );
    const metadata = readApiMigrationMetadata(state?.totals_json ?? null);
    if (
      !state ||
      state.migration_version !== CLOUD_MIGRATION_VERSION ||
      !metadata
    ) {
      throw new Error("Cloud migration checkpoint is missing.");
    }
    const localProfile = await transaction.getFirstAsync<{
      local_updated_at: string | null;
      cloud_updated_at: string | null;
    }>(
      `SELECT local_updated_at, cloud_updated_at FROM user_profiles
       WHERE clerk_user_id = ?`,
      clerkUserId,
    );
    if (!localProfile) throw new Error("Local user profile is missing.");
    if (
      shouldImportCloudVersion(
        localProfile.local_updated_at,
        localProfile.cloud_updated_at,
        profile.updatedAt,
      )
    ) {
      const cloudIsNewerThanLocalEdit =
        localProfile.local_updated_at !== null &&
        profile.updatedAt !== null &&
        Date.parse(profile.updatedAt) >
          Date.parse(localProfile.local_updated_at);
      await transaction.runAsync(
        `UPDATE user_profiles SET
           full_name = CASE
             WHEN ? OR full_name IS NULL OR full_name = '' THEN ?
             ELSE full_name END,
           email = CASE
             WHEN ? OR email IS NULL OR email = '' THEN ?
             ELSE email END,
           gender = CASE
             WHEN ? OR gender IS NULL THEN ?
             ELSE gender END,
           weight_kg = CASE
             WHEN ? OR weight_kg IS NULL THEN ?
             ELSE weight_kg END,
           daily_goal_ml = CASE
             WHEN ? OR daily_goal_ml = 2000 THEN ?
             ELSE daily_goal_ml END,
           cloud_updated_at = ?
         WHERE clerk_user_id = ?`,
        cloudIsNewerThanLocalEdit ? 1 : 0,
        profile.name,
        cloudIsNewerThanLocalEdit ? 1 : 0,
        profile.email,
        cloudIsNewerThanLocalEdit ? 1 : 0,
        profile.gender,
        cloudIsNewerThanLocalEdit ? 1 : 0,
        profile.weight,
        cloudIsNewerThanLocalEdit ? 1 : 0,
        profile.dailyGoalMl,
        profile.updatedAt,
        clerkUserId,
      );
    }
    for (const setting of settings) {
      await saveCloudPayload(transaction, clerkUserId, "settings", setting);
    }
    if (!metadata.completedCategories.includes("profile")) {
      metadata.completedCategories.push("profile");
    }
    await saveApiMigrationCheckpoint(
      transaction,
      clerkUserId,
      metadata,
      state.next_cursor,
      "in_progress",
    );
  });
};

export const applyExistingApiCategory = async (
  clerkUserId: string,
  category: Exclude<ExistingApiMigrationCategory, "profile">,
  records: CloudRecord[],
) => {
  assertUserId(clerkUserId);
  const database = await getDatabase();
  await database.withExclusiveTransactionAsync(async (transaction) => {
    const state = await transaction.getFirstAsync<{
      migration_version: number;
      next_cursor: string | null;
      totals_json: string | null;
    }>(
      `SELECT migration_version, next_cursor, totals_json
       FROM cloud_migrations WHERE clerk_user_id = ?`,
      clerkUserId,
    );
    const metadata = readApiMigrationMetadata(state?.totals_json ?? null);
    if (
      !state ||
      state.migration_version !== CLOUD_MIGRATION_VERSION ||
      !metadata
    ) {
      throw new Error("Cloud migration checkpoint is missing.");
    }
    const seenIds = new Set<string>();
    for (const record of records) {
      const id = sourceId(record);
      if (seenIds.has(id)) {
        throw new Error(`Cloud ${category} response repeated record ID ${id}.`);
      }
      seenIds.add(id);
      if (category === "cups") {
        await importCloudRecord(transaction, clerkUserId, "cups", record);
      } else {
        await saveCloudPayload(transaction, clerkUserId, category, record);
      }
      const imported =
        category === "cups"
          ? await transaction.getFirstAsync<{ found: number }>(
              `SELECT 1 AS found FROM cups
               WHERE clerk_user_id = ? AND source_cloud_id = ?
               UNION ALL
               SELECT 1 AS found FROM cloud_tombstones
               WHERE clerk_user_id = ? AND entity_type = 'cups'
                 AND source_id = ?
               LIMIT 1`,
              clerkUserId,
              id,
              clerkUserId,
              id,
            )
          : await transaction.getFirstAsync<{ found: number }>(
              `SELECT 1 AS found FROM cloud_data
               WHERE clerk_user_id = ? AND entity_type = ? AND source_id = ?`,
              clerkUserId,
              category,
              id,
            );
      if (!imported) {
        throw new Error(`Imported ${category} record ${id} failed verification.`);
      }
    }
    if (!metadata.completedCategories.includes(category)) {
      metadata.completedCategories.push(category);
    }
    await saveApiMigrationCheckpoint(
      transaction,
      clerkUserId,
      metadata,
      state.next_cursor,
      "in_progress",
    );
  });
};

const addUtcDays = (date: string, days: number) => {
  const value = new Date(`${date}T00:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
};

export const applyExistingApiWaterLogsForDate = async (
  clerkUserId: string,
  date: string,
  records: CloudRecord[],
) => {
  assertUserId(clerkUserId);
  if (!isDateKey(date)) throw new Error("Water-log migration date is invalid.");
  const database = await getDatabase();
  await database.withExclusiveTransactionAsync(async (transaction) => {
    const state = await transaction.getFirstAsync<{
      migration_version: number;
      next_cursor: string | null;
      totals_json: string | null;
    }>(
      `SELECT migration_version, next_cursor, totals_json
       FROM cloud_migrations WHERE clerk_user_id = ?`,
      clerkUserId,
    );
    const metadata = readApiMigrationMetadata(state?.totals_json ?? null);
    if (
      !state ||
      state.migration_version !== CLOUD_MIGRATION_VERSION ||
      !metadata ||
      state.next_cursor !== date
    ) {
      throw new Error("Water-log migration checkpoint changed; retry safely.");
    }
    if (!metadata.completedCategories.includes("cups")) {
      throw new Error("Cups must be imported before water-log history.");
    }
    if (records.length >= 500) {
      throw new Error(
        `The water-log endpoint returned its 500-record limit for ${date}; this date may be truncated.`,
      );
    }
    const seenIds = new Set<string>();
    for (const record of records) {
      const id = sourceId(record);
      if (seenIds.has(id)) {
        throw new Error(`Water-log response for ${date} repeated ID ${id}.`);
      }
      seenIds.add(id);
      await importCloudRecord(
        transaction,
        clerkUserId,
        "water_intake_logs",
        record,
      );
      const imported = await transaction.getFirstAsync<{ found: number }>(
        `SELECT 1 AS found FROM water_logs
         WHERE clerk_user_id = ? AND source_cloud_id = ?
         UNION ALL
         SELECT 1 AS found FROM cloud_tombstones
         WHERE clerk_user_id = ? AND entity_type = 'water_intake_logs'
           AND source_id = ?
         LIMIT 1`,
        clerkUserId,
        id,
        clerkUserId,
        id,
      );
      if (!imported) {
        throw new Error(`Water log ${id} failed SQLite import verification.`);
      }
    }

    const goal = await transaction.getFirstAsync<{ daily_goal_ml: number }>(
      `SELECT daily_goal_ml FROM user_profiles WHERE clerk_user_id = ?`,
      clerkUserId,
    );
    const statsExist = await transaction.getFirstAsync<{ source_id: string }>(
      `SELECT source_id FROM cloud_data
       WHERE clerk_user_id = ? AND entity_type = 'daily_statistics'
         AND source_id = ?`,
      clerkUserId,
      date,
    );
    if (!statsExist) {
      let totalMl = 0;
      let logCount = 0;
      for (const record of records) {
        const imported = await transaction.getFirstAsync<{
          amount_ml: number;
        }>(
          `SELECT amount_ml FROM water_logs
           WHERE clerk_user_id = ? AND source_cloud_id = ?`,
          clerkUserId,
          String(record.id),
        );
        if (imported) {
          totalMl += imported.amount_ml;
          logCount += 1;
        }
      }
      if (logCount > 0) {
        await saveCloudPayload(transaction, clerkUserId, "daily_statistics", {
          id: date,
          date,
          total_ml: totalMl,
          log_count: logCount,
          goal_met: totalMl >= (goal?.daily_goal_ml ?? 2000),
          reconstructed_from_water_logs: true,
        });
      }
    }

    await saveApiMigrationCheckpoint(
      transaction,
      clerkUserId,
      metadata,
      addUtcDays(date, 1),
      "in_progress",
    );
  });
};

export const finishExistingApiMigrationAsIncomplete = async (
  clerkUserId: string,
  reason: string,
) => {
  assertUserId(clerkUserId);
  const database = await getDatabase();
  await database.withExclusiveTransactionAsync(async (transaction) => {
    const state = await transaction.getFirstAsync<{
      migration_version: number;
      next_cursor: string | null;
      totals_json: string | null;
    }>(
      `SELECT migration_version, next_cursor, totals_json
       FROM cloud_migrations WHERE clerk_user_id = ?`,
      clerkUserId,
    );
    const metadata = readApiMigrationMetadata(state?.totals_json ?? null);
    if (
      !state ||
      state.migration_version !== CLOUD_MIGRATION_VERSION ||
      !metadata ||
      !existingApiMigrationCategories.every((category) =>
        metadata.completedCategories.includes(category),
      ) ||
      (metadata.startDate !== null &&
        (state.next_cursor === null ||
          state.next_cursor <= metadata.endDate)) ||
      (metadata.startDate === null && state.next_cursor !== null)
    ) {
      throw new Error("Supported cloud data has not finished importing.");
    }
    await saveApiMigrationCheckpoint(
      transaction,
      clerkUserId,
      metadata,
      state.next_cursor,
      "failed",
      reason,
    );
  });
};

const importCloudRecord = async (
  transaction: import("expo-sqlite").SQLiteDatabase,
  clerkUserId: string,
  collection: CloudCollection,
  record: CloudRecord,
) => {
  const id = sourceId(record);
  const cloudUpdatedAt =
    typeof record.updated_at === "string" ? record.updated_at : null;
  const tombstone = await transaction.getFirstAsync<{ source_id: string }>(
    `SELECT source_id FROM cloud_tombstones
     WHERE clerk_user_id = ? AND entity_type = ? AND source_id = ?`,
    clerkUserId,
    collection,
    id,
  );
  if (tombstone) return;

  if (collection === "water_intake_logs") {
    if (
      !Number.isInteger(record.amount_ml) ||
      Number(record.amount_ml) <= 0 ||
      typeof record.logged_at !== "string" ||
      !Number.isFinite(Date.parse(record.logged_at)) ||
      !Object.hasOwn(record, "notes") ||
      !(record.notes === null || typeof record.notes === "string")
    ) {
      throw new Error(`Cloud log ${id} is missing valid required fields.`);
    }
    const local = await transaction.getFirstAsync<{
      id: number;
      local_updated_at: string | null;
      cloud_updated_at: string | null;
    }>(
      `SELECT id, local_updated_at, cloud_updated_at FROM water_logs
       WHERE clerk_user_id = ? AND source_cloud_id = ?`,
      clerkUserId,
      id,
    );
    if (local) {
      if (
        shouldImportCloudVersion(
          local.local_updated_at,
          local.cloud_updated_at,
          cloudUpdatedAt,
        )
      ) {
        await transaction.runAsync(
          `UPDATE water_logs
           SET amount_ml = ?, logged_at = ?, notes = ?, cloud_updated_at = ?
           WHERE id = ? AND clerk_user_id = ?`,
          Number(record.amount_ml),
          record.logged_at,
          typeof record.notes === "string" ? record.notes : "",
          cloudUpdatedAt,
          local.id,
          clerkUserId,
        );
      }
    } else {
      await transaction.runAsync(
        `INSERT INTO water_logs (
           clerk_user_id, amount_ml, logged_at, notes,
           source_cloud_id, cloud_updated_at
         ) VALUES (?, ?, ?, ?, ?, ?)`,
        clerkUserId,
        Number(record.amount_ml),
        record.logged_at,
        typeof record.notes === "string" ? record.notes : "",
        id,
        cloudUpdatedAt,
      );
    }
    return;
  }

  if (collection === "cups") {
    const volume = record.volume_ml ?? record.volume;
    if (
      typeof record.name !== "string" ||
      !Number.isInteger(volume) ||
      Number(volume) <= 0
    ) {
      throw new Error(`Cloud cup ${id} is missing valid required fields.`);
    }
    const local = await transaction.getFirstAsync<{
      id: number;
      local_updated_at: string | null;
      cloud_updated_at: string | null;
    }>(
      `SELECT id, local_updated_at, cloud_updated_at FROM cups
       WHERE clerk_user_id = ? AND source_cloud_id = ?`,
      clerkUserId,
      id,
    );
    if (local) {
      if (
        shouldImportCloudVersion(
          local.local_updated_at,
          local.cloud_updated_at,
          cloudUpdatedAt,
        )
      ) {
        await transaction.runAsync(
          `UPDATE cups
           SET name = ?, volume_ml = ?, unit = ?, cloud_updated_at = ?
           WHERE id = ? AND clerk_user_id = ?`,
          record.name,
          Number(volume),
          typeof record.unit === "string" ? record.unit : "ml",
          cloudUpdatedAt,
          local.id,
          clerkUserId,
        );
      }
    } else {
      await transaction.runAsync(
        `INSERT INTO cups (
           clerk_user_id, name, volume_ml, unit,
           source_cloud_id, cloud_updated_at
         ) VALUES (?, ?, ?, ?, ?, ?)`,
        clerkUserId,
        record.name,
        Number(volume),
        typeof record.unit === "string" ? record.unit : "ml",
        id,
        cloudUpdatedAt,
      );
    }
    return;
  }

  const local = await transaction.getFirstAsync<{
    local_updated_at: string | null;
    cloud_updated_at: string | null;
  }>(
    `SELECT local_updated_at, cloud_updated_at FROM cloud_data
     WHERE clerk_user_id = ? AND entity_type = ? AND source_id = ?`,
    clerkUserId,
    collection,
    id,
  );
  if (
    local &&
    !shouldImportCloudVersion(
      local.local_updated_at,
      local.cloud_updated_at,
      cloudUpdatedAt,
    )
  ) {
    return;
  }
  await transaction.runAsync(
    `INSERT INTO cloud_data (
       clerk_user_id, entity_type, source_id, cloud_updated_at,
       local_updated_at, payload_json
     ) VALUES (?, ?, ?, ?, NULL, ?)
     ON CONFLICT(clerk_user_id, entity_type, source_id) DO UPDATE SET
       cloud_updated_at = excluded.cloud_updated_at,
       payload_json = excluded.payload_json`,
    clerkUserId,
    collection,
    id,
    cloudUpdatedAt,
    JSON.stringify(record),
  );
};

export const applyCloudBootstrapPage = async (
  clerkUserId: string,
  requestedCursor: string | null,
  page: CloudBootstrapData,
) => {
  assertUserId(clerkUserId);
  if (page.clerkId !== clerkUserId) {
    throw new Error("Refusing to import cloud data for another account.");
  }
  if (page.migrationVersion !== CLOUD_MIGRATION_VERSION) {
    throw new Error("Cloud migration version does not match the local importer.");
  }

  const database = await getDatabase();
  await database.withExclusiveTransactionAsync(async (transaction) => {
    const state = await transaction.getFirstAsync<{
      migration_version: number;
      status: CloudMigrationState["status"];
      next_cursor: string | null;
      totals_json: string | null;
      processed_json: string;
    }>(
      `SELECT migration_version, status, next_cursor, totals_json, processed_json
       FROM cloud_migrations WHERE clerk_user_id = ?`,
      clerkUserId,
    );
    if (!state) throw new Error("Cloud migration state is missing.");
    if (state.status === "completed") {
      throw new Error("Cloud migration is already complete.");
    }
    if (state.migration_version !== CLOUD_MIGRATION_VERSION) {
      throw new Error("Cloud migration version changed; retry initialization.");
    }
    if (state.next_cursor !== requestedCursor) {
      throw new Error("Cloud migration cursor changed; safely retry the migration.");
    }

    const totals = state.totals_json
      ? parseCounts(state.totals_json)
      : page.totals;
    if (!countsMatch(totals, page.totals)) {
      throw new Error("Cloud data totals changed during migration.");
    }

    if (requestedCursor === null) {
      if (totals.profile === 1 && !page.profile) {
        throw new Error("Cloud bootstrap omitted the user's profile.");
      }
      if (totals.profile === 0 && page.profile) {
        throw new Error("Cloud bootstrap profile total does not match its data.");
      }
    } else if (page.profile) {
      throw new Error("Cloud bootstrap returned the profile more than once.");
    }

    const processed = parseCounts(state.processed_json);
    if (page.profile) {
      const localProfile = await transaction.getFirstAsync<{
        local_updated_at: string | null;
        cloud_updated_at: string | null;
      }>(
        `SELECT local_updated_at, cloud_updated_at FROM user_profiles
         WHERE clerk_user_id = ?`,
        clerkUserId,
      );
      if (!localProfile) throw new Error("Local user profile is missing.");
      const cloudUpdatedAt =
        typeof page.profile.updated_at === "string"
          ? page.profile.updated_at
          : null;
      if (
        shouldImportCloudVersion(
          localProfile.local_updated_at,
          localProfile.cloud_updated_at,
          cloudUpdatedAt,
        )
      ) {
        await transaction.runAsync(
          `UPDATE user_profiles SET full_name = ?, email = ?, gender = ?,
             weight_kg = ?, daily_goal_ml = ?, cloud_updated_at = ?
           WHERE clerk_user_id = ?`,
          page.profile.name,
          page.profile.email ?? null,
          page.profile.gender,
          page.profile.weight,
          page.profile.daily_goal_ml,
          cloudUpdatedAt,
          clerkUserId,
        );
      }
      processed.profile += 1;
    }

    for (const collection of CLOUD_COLLECTIONS) {
      const records = page.collections[collection];
      for (const record of records) {
        await importCloudRecord(transaction, clerkUserId, collection, record);
      }
      processed[collection] += records.length;
      if (processed[collection] > totals[collection]) {
        throw new Error(`Cloud bootstrap exceeded the ${collection} total.`);
      }
    }
    if (processed.profile > totals.profile) {
      throw new Error("Cloud bootstrap exceeded the profile total.");
    }

    await transaction.runAsync(
      `UPDATE cloud_migrations
       SET status = ?, next_cursor = ?, totals_json = ?, processed_json = ?,
           error = NULL, updated_at = ?
       WHERE clerk_user_id = ?`,
      page.nextCursor === null ? "ready_to_complete" : "in_progress",
      page.nextCursor,
      JSON.stringify(totals),
      JSON.stringify(processed),
      new Date().toISOString(),
      clerkUserId,
    );
  });
};

export const completeCloudMigration = async (clerkUserId: string) => {
  assertUserId(clerkUserId);
  const database = await getDatabase();
  await database.withExclusiveTransactionAsync(async (transaction) => {
    const state = await transaction.getFirstAsync<{
      status: CloudMigrationState["status"];
      totals_json: string | null;
      processed_json: string;
      next_cursor: string | null;
    }>(
      `SELECT status, totals_json, processed_json, next_cursor
       FROM cloud_migrations WHERE clerk_user_id = ?`,
      clerkUserId,
    );
    if (
      state?.status !== "ready_to_complete" ||
      !state.totals_json ||
      state.next_cursor !== null
    ) {
      throw new Error("Cloud migration has not reached its final page.");
    }
    const totals = parseCounts(state.totals_json);
    const processed = parseCounts(state.processed_json);
    if (!countsMatch(totals, processed)) {
      throw new Error("Cloud migration record totals could not be verified.");
    }

    for (const collection of CLOUD_COLLECTIONS) {
      const entityType = collection;
      const table = collection === "water_intake_logs" ? "water_logs" : collection;
      const dataCount = collection === "water_intake_logs" || collection === "cups"
        ? await transaction.getFirstAsync<{ count: number }>(
            `SELECT COUNT(*) AS count FROM ${table}
             WHERE clerk_user_id = ? AND source_cloud_id IS NOT NULL`,
            clerkUserId,
          )
        : await transaction.getFirstAsync<{ count: number }>(
            `SELECT COUNT(*) AS count FROM cloud_data
             WHERE clerk_user_id = ? AND entity_type = ?`,
            clerkUserId,
            entityType,
          );
      const tombstoneCount = await transaction.getFirstAsync<{ count: number }>(
        `SELECT COUNT(*) AS count FROM cloud_tombstones
         WHERE clerk_user_id = ? AND entity_type = ?`,
        clerkUserId,
        entityType,
      );
      if (
        (dataCount?.count ?? 0) + (tombstoneCount?.count ?? 0) !==
        totals[collection]
      ) {
        throw new Error(`Imported ${collection} records failed verification.`);
      }
    }

    if (totals.profile > 0) {
      const profile = await transaction.getFirstAsync<{
        clerk_user_id: string;
        cloud_updated_at: string | null;
      }>(
        `SELECT clerk_user_id, cloud_updated_at FROM user_profiles
         WHERE clerk_user_id = ?`,
        clerkUserId,
      );
      if (!profile) throw new Error("Imported profile failed verification.");
    }

    const badges = await transaction.getAllAsync<{ payload_json: string }>(
      `SELECT payload_json FROM cloud_data
       WHERE clerk_user_id = ? AND entity_type = 'badges'`,
      clerkUserId,
    );
    const badgeIds = new Set<string>();
    for (const row of badges) {
      const badge: unknown = JSON.parse(row.payload_json);
      if (badge && typeof badge === "object") {
        const item = badge as Record<string, unknown>;
        if (item.id !== undefined) badgeIds.add(String(item.id));
        if (item.badge_id !== undefined) badgeIds.add(String(item.badge_id));
      }
    }
    const earnedBadges = await transaction.getAllAsync<{ payload_json: string }>(
      `SELECT payload_json FROM cloud_data
       WHERE clerk_user_id = ? AND entity_type = 'user_badges'`,
      clerkUserId,
    );
    for (const row of earnedBadges) {
      const earned: unknown = JSON.parse(row.payload_json);
      if (
        earned &&
        typeof earned === "object" &&
        "badge_id" in earned &&
        !badgeIds.has(String((earned as Record<string, unknown>).badge_id))
      ) {
        throw new Error("An earned badge is missing its local badge definition.");
      }
    }

    await transaction.runAsync(
      `UPDATE cloud_migrations
       SET status = 'completed', error = NULL, updated_at = ?
       WHERE clerk_user_id = ?`,
      new Date().toISOString(),
      clerkUserId,
    );
  });
};

export const getLocalProfile = async (
  clerkUserId: string,
): Promise<LocalProfile> => {
  assertUserId(clerkUserId);
  const database = await getDatabase();
  const row = await database.getFirstAsync<{
    full_name: string | null;
    email: string | null;
    gender: string | null;
    weight_kg: number | null;
    daily_goal_ml: number;
  }>(
    `SELECT full_name, email, gender, weight_kg, daily_goal_ml
     FROM user_profiles WHERE clerk_user_id = ?`,
    clerkUserId,
  );

  if (!row) {
    throw new Error("The local user profile has not been initialized.");
  }

  return {
    fullName: row.full_name,
    email: row.email,
    gender: row.gender,
    weightKg: row.weight_kg,
    dailyGoalMl: row.daily_goal_ml,
  };
};

export const getLocalCloudRecords = async (
  clerkUserId: string,
  entityType: string,
): Promise<CloudRecord[]> => {
  assertUserId(clerkUserId);
  const database = await getDatabase();
  const rows = await database.getAllAsync<{ payload_json: string }>(
    `SELECT payload_json FROM cloud_data
     WHERE clerk_user_id = ? AND entity_type = ?
     ORDER BY source_id`,
    clerkUserId,
    entityType,
  );
  return rows.map((row) => {
    const record: unknown = JSON.parse(row.payload_json);
    if (
      !record ||
      typeof record !== "object" ||
      !("id" in record) ||
      (typeof record.id !== "string" && typeof record.id !== "number")
    ) {
      throw new Error(`Saved local ${entityType} data is invalid.`);
    }
    return record as CloudRecord;
  });
};

export const updateLocalProfile = async (
  clerkUserId: string,
  profile: LocalProfile,
) => {
  assertUserId(clerkUserId);
  if (!Number.isInteger(profile.dailyGoalMl) || profile.dailyGoalMl <= 0) {
    throw new Error("Daily goal must be a positive number.");
  }
  if (
    profile.weightKg !== null &&
    (!Number.isFinite(profile.weightKg) || profile.weightKg <= 0)
  ) {
    throw new Error("Weight must be a positive number.");
  }

  const database = await getDatabase();
  const result = await database.runAsync(
    `UPDATE user_profiles
     SET full_name = COALESCE(?, full_name),
         email = COALESCE(?, email), gender = ?, weight_kg = ?,
         daily_goal_ml = ?, local_updated_at = ?
     WHERE clerk_user_id = ?`,
    profile.fullName ?? null,
    profile.email ?? null,
    profile.gender,
    profile.weightKg,
    profile.dailyGoalMl,
    new Date().toISOString(),
    clerkUserId,
  );

  if (result.changes === 0) {
    throw new Error("The local user profile has not been initialized.");
  }
};

export const getLocalCups = async (
  clerkUserId: string,
): Promise<LocalCup[]> => {
  assertUserId(clerkUserId);
  const database = await getDatabase();
  const rows = await database.getAllAsync<CupRow>(
    `SELECT id, name, volume_ml, unit
     FROM cups WHERE clerk_user_id = ? ORDER BY id`,
    clerkUserId,
  );
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    volume: row.volume_ml,
    unit: row.unit,
  }));
};

export const addLocalCup = async (
  clerkUserId: string,
  name: string,
  volumeMl: number,
): Promise<LocalCup> => {
  assertUserId(clerkUserId);
  if (!name.trim() || !Number.isInteger(volumeMl) || volumeMl <= 0) {
    throw new Error("Enter a cup name and a positive whole-number volume.");
  }

  const database = await getDatabase();
  const result = await database.runAsync(
    `INSERT INTO cups (
       clerk_user_id, name, volume_ml, unit, local_updated_at
     ) VALUES (?, ?, ?, 'ml', ?)`,
    clerkUserId,
    name.trim(),
    volumeMl,
    new Date().toISOString(),
  );

  return {
    id: result.lastInsertRowId,
    name: name.trim(),
    volume: volumeMl,
    unit: "ml",
  };
};

export const deleteLocalCup = async (
  clerkUserId: string,
  cupId: number,
): Promise<boolean> => {
  assertUserId(clerkUserId);
  const database = await getDatabase();
  let deleted = false;
  await database.withExclusiveTransactionAsync(async (transaction) => {
    const cup = await transaction.getFirstAsync<{ source_cloud_id: string | null }>(
      `SELECT source_cloud_id FROM cups
       WHERE id = ? AND clerk_user_id = ?`,
      cupId,
      clerkUserId,
    );
    if (!cup) return;
    if (cup.source_cloud_id !== null) {
      await transaction.runAsync(
        `INSERT OR IGNORE INTO cloud_tombstones (
           clerk_user_id, entity_type, source_id, deleted_at
         ) VALUES (?, 'cups', ?, ?)`,
        clerkUserId,
        cup.source_cloud_id,
        new Date().toISOString(),
      );
    }
    const result = await transaction.runAsync(
      `DELETE FROM cups WHERE id = ? AND clerk_user_id = ?`,
      cupId,
      clerkUserId,
    );
    deleted = result.changes > 0;
  });
  return deleted;
};

export const getLocalWaterLogs = async (
  clerkUserId: string,
  range?: { start: Date; end: Date },
): Promise<WaterLogRecord[]> => {
  assertUserId(clerkUserId);
  const database = await getDatabase();

  const rows = range
    ? await database.getAllAsync<WaterLogRecord>(
        `SELECT id, amount_ml, logged_at, notes
         FROM water_logs
         WHERE clerk_user_id = ? AND logged_at >= ? AND logged_at < ?
         ORDER BY logged_at DESC`,
        clerkUserId,
        range.start.toISOString(),
        range.end.toISOString(),
      )
    : await database.getAllAsync<WaterLogRecord>(
        `SELECT id, amount_ml, logged_at, notes
         FROM water_logs WHERE clerk_user_id = ?
         ORDER BY logged_at DESC`,
        clerkUserId,
      );

  return rows;
};

export const getTodayWaterLogs = (clerkUserId: string) =>
  getLocalWaterLogs(clerkUserId, getLocalDayBounds());

export const getThisWeekWaterLogs = (clerkUserId: string) =>
  getLocalWaterLogs(clerkUserId, getCurrentWeekBounds());

export const addLocalWaterLog = async (
  clerkUserId: string,
  amountMl: number,
  notes: string,
): Promise<WaterLogRecord> => {
  assertUserId(clerkUserId);
  if (!Number.isInteger(amountMl) || amountMl <= 0) {
    throw new Error("Water amount must be a positive whole number.");
  }

  const loggedAt = new Date().toISOString();
  const database = await getDatabase();
  const result = await database.runAsync(
    `INSERT INTO water_logs (
       clerk_user_id, amount_ml, logged_at, notes, local_updated_at
     ) VALUES (?, ?, ?, ?, ?)`,
    clerkUserId,
    amountMl,
    loggedAt,
    notes,
    loggedAt,
  );

  return {
    id: result.lastInsertRowId,
    amount_ml: amountMl,
    logged_at: loggedAt,
    notes,
  };
};

export const deleteLocalWaterLog = async (
  clerkUserId: string,
  logId: number,
): Promise<boolean> => {
  assertUserId(clerkUserId);
  const database = await getDatabase();
  let deleted = false;
  await database.withExclusiveTransactionAsync(async (transaction) => {
    const log = await transaction.getFirstAsync<{
      source_cloud_id: string | null;
    }>(
      `SELECT source_cloud_id FROM water_logs
       WHERE id = ? AND clerk_user_id = ?`,
      logId,
      clerkUserId,
    );
    if (!log) return;
    if (log.source_cloud_id !== null) {
      await transaction.runAsync(
        `INSERT OR IGNORE INTO cloud_tombstones (
           clerk_user_id, entity_type, source_id, deleted_at
         ) VALUES (?, 'water_intake_logs', ?, ?)`,
        clerkUserId,
        log.source_cloud_id,
        new Date().toISOString(),
      );
    }
    const result = await transaction.runAsync(
      `DELETE FROM water_logs WHERE id = ? AND clerk_user_id = ?`,
      logId,
      clerkUserId,
    );
    deleted = result.changes > 0;
  });
  return deleted;
};

export const updateLocalWaterLog = async (
  clerkUserId: string,
  logId: number,
  amountMl: number,
  notes: string,
): Promise<boolean> => {
  assertUserId(clerkUserId);
  if (!Number.isInteger(amountMl) || amountMl <= 0) {
    throw new Error("Water amount must be a positive whole number.");
  }

  const database = await getDatabase();
  const result = await database.runAsync(
    `UPDATE water_logs
     SET amount_ml = ?, notes = ?, local_updated_at = ?
     WHERE id = ? AND clerk_user_id = ?`,
    amountMl,
    notes,
    new Date().toISOString(),
    logId,
    clerkUserId,
  );
  return result.changes > 0;
};
