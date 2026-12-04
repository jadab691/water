import { apiClient, type ApiResponse } from "@/utils/api";
import {
  applyExistingApiCategory,
  applyExistingApiProfile,
  applyExistingApiWaterLogsForDate,
  beginExistingApiMigration,
  finishExistingApiMigrationAsIncomplete,
  getExistingApiMigrationProgress,
  markCloudMigrationFailed,
} from "@/utils/localDatabase";
import type {
  CloudRecord,
  ExistingApiMigrationCategory,
  ExistingApiMigrationProgress,
} from "@/utils/cloudMigrationTypes";

type JsonObject = Record<string, unknown>;

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const migrationEndpoint = (path: string, clerkUserId: string) =>
  `${path}?clerkUserId=${encodeURIComponent(clerkUserId)}`;

const requireResponseData = <T,>(
  response: ApiResponse<T>,
  endpoint: string,
): T => {
  if (!response.success || response.fromCache || response.data === undefined) {
    throw new Error(
      response.fromCache
        ? `A fresh response was not received from ${endpoint}.`
        : response.message || `The ${endpoint} request failed.`,
    );
  }
  return response.data;
};

const requestExistingData = async (
  endpoint: string,
  clerkUserId: string,
) => {
  const path = migrationEndpoint(endpoint, clerkUserId);
  const response = await apiClient.makeRequest<unknown>(path, {
    forceRefresh: true,
  });
  return requireResponseData(response, endpoint);
};

const nestedData = (value: unknown): unknown => {
  if (!isObject(value)) return value;
  return value.data ?? value;
};

const requiredString = (value: unknown, field: string): string => {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Cloud response is missing ${field}.`);
  }
  return value;
};

const requiredRecordId = (value: unknown, field = "id"): string | number => {
  if (
    (typeof value !== "string" && typeof value !== "number") ||
    String(value).trim() === "" ||
    (typeof value === "number" && !Number.isSafeInteger(value))
  ) {
    throw new Error(`Cloud response is missing a stable ${field}.`);
  }
  return value;
};

const parseNumber = (value: unknown, field: string): number => {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim()
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(parsed)) {
    throw new Error(`Cloud response contains an invalid ${field}.`);
  }
  return parsed;
};

const parseRecords = (value: unknown, label: string): JsonObject[] => {
  const unwrapped = nestedData(value);
  const keyedRecords =
    isObject(unwrapped) && label === "cups"
      ? unwrapped.cups
      : isObject(unwrapped) && label === "water logs"
        ? unwrapped.logs
        : unwrapped;
  if (!Array.isArray(keyedRecords) || !keyedRecords.every(isObject)) {
    throw new Error(`Cloud response for ${label} is not a record list.`);
  }
  return keyedRecords;
};

const cloudRecord = (record: JsonObject, id = record.id): CloudRecord => ({
  ...record,
  id: requiredRecordId(id),
});

const parseProfile = (
  value: unknown,
  clerkEmail: string | undefined,
): {
  profile: {
    name: string | null;
    email: string | null;
    gender: string | null;
    weight: number | null;
    dailyGoalMl: number;
    updatedAt: string | null;
  };
  settings: CloudRecord[];
} => {
  const data = nestedData(value);
  if (!isObject(data)) {
    throw new Error("Cloud profile response is not an object.");
  }
  const profileCandidate = data.profile ?? data.general ?? data;
  if (!isObject(profileCandidate)) {
    throw new Error("Cloud profile response is missing profile fields.");
  }
  const settingsCandidate = data.settings ?? data;
  const settings = isObject(settingsCandidate)
    ? settingsCandidate
    : {};
  const goal = parseNumber(
    profileCandidate.daily_goal_ml ?? settings.daily_goal_ml,
    "daily hydration goal",
  );
  if (!Number.isInteger(goal) || goal <= 0) {
    throw new Error("Cloud profile contains an invalid daily hydration goal.");
  }

  const rawWeight = profileCandidate.weight;
  const weight =
    rawWeight === null || rawWeight === undefined
      ? null
      : parseNumber(rawWeight, "weight");
  const name = profileCandidate.name;
  const gender = profileCandidate.gender;
  if (name !== undefined && name !== null && typeof name !== "string") {
    throw new Error("Cloud profile contains an invalid name.");
  }
  if (gender !== undefined && gender !== null && typeof gender !== "string") {
    throw new Error("Cloud profile contains an invalid gender.");
  }
  const rawEmail = data.email ?? profileCandidate.email ?? clerkEmail ?? null;
  if (rawEmail !== null && typeof rawEmail !== "string") {
    throw new Error("Cloud profile contains an invalid email.");
  }
  const updatedAt = profileCandidate.updated_at ?? data.updated_at ?? null;
  if (
    updatedAt !== null &&
    (typeof updatedAt !== "string" || !Number.isFinite(Date.parse(updatedAt)))
  ) {
    throw new Error("Cloud profile contains an invalid updated_at timestamp.");
  }

  const knownSettings = [
    "reminder_enabled",
    "reminder_schedule",
    "reminder_sound",
    "notifications_enabled",
    "theme",
  ] as const;
  const settingsRecord: JsonObject = {};
  for (const key of knownSettings) {
    if (key in settings) settingsRecord[key] = settings[key];
  }
  const settingsRecords: CloudRecord[] = Object.keys(settingsRecord).length
    ? [{ id: "profile-settings", ...settingsRecord }]
    : [];

  return {
    profile: {
      name: name ?? null,
      email: rawEmail,
      gender: gender ?? null,
      weight,
      dailyGoalMl: goal,
      updatedAt,
    },
    settings: settingsRecords,
  };
};

const parseCups = (value: unknown): CloudRecord[] =>
  parseRecords(value, "cups").map((cup) => {
    const id = requiredRecordId(cup.id);
    const volume = parseNumber(cup.volume_ml ?? cup.volume ?? cup.amount, "cup volume");
    if (!Number.isInteger(volume) || volume <= 0) {
      throw new Error(`Cloud cup ${id} has an invalid volume.`);
    }
    if (typeof cup.name !== "string" || !cup.name.trim()) {
      throw new Error(`Cloud cup ${id} has an invalid name.`);
    }
    return {
      ...cup,
      id,
      volume_ml: volume,
      name: cup.name,
    };
  });

const parseDailyStatistics = (value: unknown): CloudRecord[] => {
  const data = nestedData(value);
  if (!isObject(data)) {
    throw new Error("Cloud daily statistics response is not an object.");
  }
  const date = requiredString(data.date, "daily-statistics date");
  const total = parseNumber(data.total_ml, "daily total");
  const logCount = parseNumber(data.log_count, "daily log count");
  if (!Number.isInteger(total) || total < 0 || !Number.isInteger(logCount) || logCount < 0) {
    throw new Error("Cloud daily statistics contain invalid totals.");
  }
  return [{ ...data, id: date, date, total_ml: total, log_count: logCount }];
};

const parseWeeklyStatistics = (value: unknown): CloudRecord[] => {
  const data = nestedData(value);
  if (!isObject(data) || !Array.isArray(data.week)) {
    throw new Error("Cloud weekly statistics response has an invalid week.");
  }
  const weekStart = requiredString(data.weekStart, "weekly-statistics weekStart");
  if (
    !data.week.every(
      (entry) =>
        isObject(entry) &&
        typeof entry.date === "string" &&
        Number.isFinite(Number(entry.total_ml)),
    )
  ) {
    throw new Error("Cloud weekly statistics contain an invalid day.");
  }
  return [{ ...data, id: weekStart }];
};

const parseAchievements = (value: unknown): CloudRecord[] => {
  const data = nestedData(value);
  const achievements = Array.isArray(data)
    ? data
    : isObject(data)
      ? data.achievements ?? data.data
      : null;
  if (
    !Array.isArray(achievements) ||
    !achievements.every(isObject)
  ) {
    throw new Error("Cloud achievements response is not a record list.");
  }
  return achievements.map((achievement) =>
    cloudRecord(
      achievement,
      achievement.badge_id ?? achievement.badgeId ?? achievement.id,
    ),
  );
};

const parseWaterLogs = (value: unknown): CloudRecord[] =>
  parseRecords(value, "water logs").map((log) => {
    const id = requiredRecordId(log.id);
    const amount = parseNumber(log.amount_ml ?? log.amount, "water amount");
    const loggedAt = requiredString(log.logged_at, "water-log timestamp");
    if (!Number.isInteger(amount) || amount <= 0 || !Number.isFinite(Date.parse(loggedAt))) {
      throw new Error(`Cloud water log ${id} has invalid amount or timestamp.`);
    }
    if (!Object.hasOwn(log, "notes") || !(log.notes === null || typeof log.notes === "string")) {
      throw new Error(`Cloud water log ${id} is missing its notes field.`);
    }
    return {
      ...log,
      id,
      amount_ml: amount,
      logged_at: loggedAt,
      notes: log.notes,
    };
  });

const categoryFetchers: {
  category: Exclude<ExistingApiMigrationCategory, "profile">;
  endpoint: string;
  parse: (value: unknown) => CloudRecord[];
}[] = [
  {
    category: "cups",
    endpoint: "/api/users/cups",
    parse: parseCups,
  },
  {
    category: "daily_statistics",
    endpoint: "/api/users/daily-stats",
    parse: parseDailyStatistics,
  },
  {
    category: "weekly_statistics",
    endpoint: "/api/users/weekly-stats",
    parse: parseWeeklyStatistics,
  },
  {
    category: "achievements",
    endpoint: "/api/users/achievements",
    parse: parseAchievements,
  },
];

const toUtcDate = (date: Date) => date.toISOString().slice(0, 10);

const nextUtcDate = (date: string) => {
  const next = new Date(`${date}T00:00:00.000Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return toUtcDate(next);
};

const refreshProgress = async (
  clerkUserId: string,
  onProgress?: (progress: ExistingApiMigrationProgress) => void,
) => {
  const progress = await getExistingApiMigrationProgress(clerkUserId);
  onProgress?.(progress);
  return progress;
};

export async function migrateExistingUserCloudData({
  clerkUserId,
  clerkEmail,
  clerkCreatedAt,
  onProgress,
}: {
  clerkUserId: string;
  clerkEmail?: string;
  clerkCreatedAt: Date | null;
  onProgress?: (progress: ExistingApiMigrationProgress) => void;
}): Promise<void> {
  if (!clerkUserId.trim()) throw new Error("A signed-in Clerk user ID is required.");
  const startDate = clerkCreatedAt ? toUtcDate(clerkCreatedAt) : null;
  let progress = await beginExistingApiMigration(
    clerkUserId,
    startDate,
    toUtcDate(new Date()),
  );
  onProgress?.(progress);
  if (progress.status === "completed") return;

  try {
    if (!progress.completedCategories.includes("profile")) {
      const profileResponse = await requestExistingData(
        "/api/users/profile",
        clerkUserId,
      );
      const parsed = parseProfile(profileResponse, clerkEmail);
      await applyExistingApiProfile(
        clerkUserId,
        parsed.profile,
        parsed.settings,
      );
      progress = await refreshProgress(clerkUserId, onProgress);
    }

    for (const fetcher of categoryFetchers) {
      if (progress.completedCategories.includes(fetcher.category)) continue;
      const response = await requestExistingData(
        fetcher.endpoint,
        clerkUserId,
      );
      const records = fetcher.parse(response);
      await applyExistingApiCategory(
        clerkUserId,
        fetcher.category,
        records,
      );
      progress = await refreshProgress(clerkUserId, onProgress);
    }

    if (progress.nextDate) {
      const endDate = progress.endDate;
      if (!endDate) {
        throw new Error("Saved cloud migration date range is missing.");
      }
      let date = progress.nextDate;
      while (date <= endDate) {
        const endpoint =
          `/api/users/water-logs?clerkUserId=${encodeURIComponent(clerkUserId)}` +
          `&date=${encodeURIComponent(date)}&limit=500`;
        const response = await apiClient.makeRequest<unknown>(endpoint, {
          forceRefresh: true,
        });
        const logs = parseWaterLogs(
          requireResponseData(response, "/api/users/water-logs"),
        );
        if (logs.length >= 500) {
          throw new Error(
            `Water-log history for ${date} reached the 500-record limit; migration paused to avoid silently missing records.`,
          );
        }
        await applyExistingApiWaterLogsForDate(clerkUserId, date, logs);
        date = nextUtcDate(date);
        progress = await refreshProgress(clerkUserId, onProgress);
      }
    }

    await finishExistingApiMigrationAsIncomplete(
      clerkUserId,
      progress.startDate
        ? `Imported available data from ${progress.startDate} through ${progress.endDate}; the backend exposes no earliest-record date, so complete historical coverage cannot be verified.`
        : "Profile, cups, available statistics, and achievements were imported, but no reliable earliest water-log date is available.",
    );
    await refreshProgress(clerkUserId, onProgress);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Cloud data migration failed.";
    await markCloudMigrationFailed(clerkUserId, message);
    await refreshProgress(clerkUserId, onProgress);
    throw error;
  }
}
