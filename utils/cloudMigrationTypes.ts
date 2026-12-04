export const CLOUD_MIGRATION_VERSION = 2;

export const CLOUD_COLLECTIONS = [
  "water_intake_logs",
  "daily_statistics",
  "badges",
  "user_badges",
  "streaks",
  "quick_add_presets",
  "cups",
  "goals",
  "ai_interactions",
  "reminders",
  "settings",
] as const;

export type CloudCollection = (typeof CLOUD_COLLECTIONS)[number];
export type CloudCounts = Record<CloudCollection, number> & { profile: number };

export type CloudRecord = {
  id: string | number;
  updated_at?: string | null;
  [key: string]: unknown;
};

export type CloudProfile = {
  name: string | null;
  email: string | null;
  gender: string | null;
  weight: number | null;
  daily_goal_ml: number;
  updated_at?: string | null;
};

export type CloudBootstrapData = {
  clerkId: string;
  migrationVersion: number;
  profile: CloudProfile | null;
  collections: Record<CloudCollection, CloudRecord[]>;
  totals: CloudCounts;
  nextCursor: string | null;
};

export type ExistingApiMigrationCategory =
  | "profile"
  | "cups"
  | "daily_statistics"
  | "weekly_statistics"
  | "achievements";

export type ExistingApiMigrationProgress = {
  status:
    | "pending"
    | "in_progress"
    | "ready_to_complete"
    | "completed"
    | "failed";
  nextDate: string | null;
  startDate: string | null;
  endDate: string | null;
  completedCategories: ExistingApiMigrationCategory[];
  importedWaterLogs: number;
  importedCups: number;
  importedDailyStatistics: number;
  importedWeeklyStatistics: number;
  importedAchievements: number;
  error: string | null;
};
