import BottomNavbar from "@/components/BottomNavbar";
import { useAppAuth } from "@/utils/auth";
import {
  getExistingApiMigrationProgress,
  initializeLocalUser,
  markCloudMigrationFailed,
} from "@/utils/localDatabase";
import { migrateExistingUserCloudData } from "@/utils/existingCloudMigration";
import type { ExistingApiMigrationProgress } from "@/utils/cloudMigrationTypes";
import { Redirect, Stack } from "expo-router";
import React, { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Text as NativeText,
  TouchableOpacity,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

export default function MainLayout() {
  const { isSignedIn, isLoaded, user, getSessionToken } = useAppAuth();
  const insets = useSafeAreaInsets();
  const [databaseState, setDatabaseState] = useState<{
    userId: string;
    status: "ready" | "error";
  } | null>(null);
  const [retryCount, setRetryCount] = useState(0);
  const [migrationRetryCount, setMigrationRetryCount] = useState(0);
  const [migrationState, setMigrationState] = useState<{
    userId: string;
    progress: ExistingApiMigrationProgress;
    running: boolean;
  } | null>(null);
  const migrationRunning = useRef(new Set<string>());

  useEffect(() => {
    if (!isLoaded || !isSignedIn || !user?.id) {
      return;
    }

    let active = true;

    initializeLocalUser(
      user.id,
      user.fullName || user.firstName,
      user.primaryEmailAddress?.emailAddress,
    )
      .then(() => {
        if (active) setDatabaseState({ userId: user.id, status: "ready" });
      })
      .catch((error: unknown) => {
        console.error("Could not initialize local user data:", error);
        if (active) setDatabaseState({ userId: user.id, status: "error" });
      });

    return () => {
      active = false;
    };
  }, [
    isLoaded,
    isSignedIn,
    user?.id,
    user?.fullName,
    user?.firstName,
    user?.primaryEmailAddress?.emailAddress,
    retryCount,
  ]);

  useEffect(() => {
    if (
      !isLoaded ||
      !isSignedIn ||
      !user?.id ||
      databaseState?.userId !== user.id ||
      databaseState.status !== "ready" ||
      migrationRunning.current.has(user.id)
    ) {
      return;
    }

    let active = true;
    migrationRunning.current.add(user.id);
    void (async () => {
      try {
        let progress = await getExistingApiMigrationProgress(user.id);
        if (active) {
          setMigrationState({
            userId: user.id,
            progress,
            running: false,
          });
        }
        if (progress.status === "completed") return;
        if (progress.status === "failed" && migrationRetryCount === 0) return;

        const sessionToken = await getSessionToken();
        if (!sessionToken) return;

        if (active) {
          setMigrationState({
            userId: user.id,
            progress: { ...progress, status: "in_progress", error: null },
            running: true,
          });
        }
        await migrateExistingUserCloudData({
          clerkUserId: user.id,
          clerkEmail: user.primaryEmailAddress?.emailAddress,
          clerkCreatedAt: user.createdAt ? new Date(user.createdAt) : null,
          onProgress: (nextProgress) => {
            if (active) {
              setMigrationState({
                userId: user.id,
                progress: nextProgress,
                running: nextProgress.status === "in_progress",
              });
            }
          },
        });
        progress = await getExistingApiMigrationProgress(user.id);
        if (active) {
          setMigrationState({
            userId: user.id,
            progress,
            running: false,
          });
        }
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Cloud migration failed.";
        await markCloudMigrationFailed(user.id, message).catch(
          (saveError: unknown) => {
            console.error("Could not save cloud migration failure:", saveError);
          },
        );
        const progress = await getExistingApiMigrationProgress(user.id).catch(
          () => null,
        );
        if (active && progress) {
          setMigrationState({
            userId: user.id,
            progress,
            running: false,
          });
        }
      } finally {
        migrationRunning.current.delete(user.id);
      }
    })();

    return () => {
      active = false;
    };
  }, [
    databaseState,
    getSessionToken,
    isLoaded,
    isSignedIn,
    migrationRetryCount,
    user?.createdAt,
    user?.id,
    user?.primaryEmailAddress?.emailAddress,
  ]);

  if (!isLoaded) {
    return (
      <View className="flex-1 bg-[#FAFAFA] justify-center items-center">
        <ActivityIndicator size="large" color="#0090C8" />
      </View>
    );
  }

  if (!isSignedIn) {
    return <Redirect href={"/login"} />;
  }

  const localDataState =
    databaseState?.userId === user?.id
      ? databaseState?.status
      : undefined;

  if (localDataState === "error") {
    return (
      <View className="flex-1 bg-[#FAFAFA] justify-center items-center px-8">
        <NativeText className="text-center text-[#27272A] mb-4">
          Your local data could not be opened. Please retry.
        </NativeText>
        <TouchableOpacity
          onPress={() => setRetryCount((count) => count + 1)}
          className="bg-[#0090C8] rounded-xl px-6 py-3"
        >
          <NativeText className="text-white">Retry</NativeText>
        </TouchableOpacity>
      </View>
    );
  }

  if (!user?.id) {
    return (
      <View className="flex-1 bg-[#FAFAFA] justify-center items-center px-8">
        <NativeText className="text-center text-[#27272A]">
          Your account could not be restored. Connect to the internet and reopen
          the app to sign in again.
        </NativeText>
      </View>
    );
  }

  if (localDataState !== "ready") {
    return (
      <View className="flex-1 bg-[#FAFAFA] justify-center items-center">
        <ActivityIndicator size="large" color="#0090C8" />
      </View>
    );
  }

  return (
    <View className="flex-1 bg-[#FAFAFA]" style={{ paddingTop: insets.top }}>
      {migrationState?.userId === user.id &&
        migrationState.progress.status !== "completed" && (
          <View className="mx-4 mb-2 flex-row items-center justify-between rounded-xl border border-[#BAE6FD] bg-[#F0F9FF] px-3 py-2">
            <NativeText className="mr-3 flex-1 text-xs text-[#075985]">
              {migrationState.running
                ? `Importing: ${migrationState.progress.importedWaterLogs} water logs, ${migrationState.progress.importedCups} cups, ${migrationState.progress.importedDailyStatistics} daily stats, and ${migrationState.progress.importedAchievements} achievements saved.`
                : migrationState.progress.error ||
                  "Cloud data migration has not completed."}
            </NativeText>
            {!migrationState.running &&
              !migrationState.progress.error?.includes(
                "backend exposes no earliest-record date",
              ) &&
              !migrationState.progress.error?.includes(
                "no reliable earliest water-log date",
              ) &&
              !migrationState.progress.error?.includes(
                "500-record limit",
              ) && (
                <TouchableOpacity
                  onPress={() =>
                    setMigrationRetryCount((count) => count + 1)
                  }
                >
                  <NativeText className="text-xs font-bold text-[#0369A1]">
                    Retry
                  </NativeText>
                </TouchableOpacity>
              )}
          </View>
        )}
      <Stack
        screenOptions={{
          headerShown: false,
          animation: "fade",
          animationDuration: 150,
          contentStyle: { backgroundColor: "#FAFAFA" },
        }}
      />
      <BottomNavbar />
    </View>
  );
}
