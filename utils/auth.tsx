import { useAuth as useClerkAuth, useUser as useClerkUser } from "@clerk/clerk-expo";
import * as SecureStore from "expo-secure-store";
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
} from "react";

export type AppUser = {
  id: string;
  firstName: string;
  lastName: string;
  fullName: string;
  primaryEmailAddress?: { emailAddress: string };
  hasImage?: boolean;
  imageUrl?: string;
  createdAt?: string | null;
  update?: (data: any) => Promise<any>;
};

type AuthContextType = {
  isSignedIn: boolean;
  isLoaded: boolean;
  user: AppUser | null;
  getSessionToken: () => Promise<string | null>;
  signOut: () => Promise<void>;
};

const AuthContext = createContext<AuthContextType>({
  isSignedIn: false,
  isLoaded: false,
  user: null,
  getSessionToken: async () => null,
  signOut: async () => {},
});

const OFFLINE_USER_KEY = "smart-hydrate.offline-user";
const CLERK_LOAD_TIMEOUT_MS = 5000;

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const {
    getToken: getClerkSessionToken,
    isLoaded: clerkIsLoaded,
    isSignedIn: clerkIsSignedIn,
    signOut: clerkSignOut,
  } = useClerkAuth({ treatPendingAsSignedOut: false });
  const { user: clerkUser, isLoaded: clerkUserIsLoaded } = useClerkUser();
  const [cachedUser, setCachedUser] = useState<AppUser | null>(null);
  const [offlineUserLoaded, setOfflineUserLoaded] = useState(false);
  const [clerkLoadTimedOut, setClerkLoadTimedOut] = useState(false);

  useEffect(() => {
    let active = true;

    SecureStore.getItemAsync(OFFLINE_USER_KEY)
      .then((value) => {
        if (!active || !value) return;

        try {
          const parsed = JSON.parse(value) as Partial<AppUser>;
          if (typeof parsed.id !== "string" || !parsed.id.trim()) {
            throw new Error("Cached offline user has no valid ID.");
          }

          setCachedUser({
            id: parsed.id,
            firstName:
              typeof parsed.firstName === "string" ? parsed.firstName : "User",
            lastName: typeof parsed.lastName === "string" ? parsed.lastName : "",
            fullName:
              typeof parsed.fullName === "string" ? parsed.fullName : "User",
            primaryEmailAddress:
              parsed.primaryEmailAddress &&
              typeof parsed.primaryEmailAddress.emailAddress === "string"
                ? parsed.primaryEmailAddress
                : undefined,
            createdAt:
              typeof parsed.createdAt === "string" &&
              Number.isFinite(Date.parse(parsed.createdAt))
                ? parsed.createdAt
                : null,
          });
        } catch (error) {
          console.error("Could not read the saved offline user:", error);
        }
      })
      .catch((error: unknown) => {
        console.error("Could not access the saved offline user:", error);
      })
      .finally(() => {
        if (active) setOfflineUserLoaded(true);
      });

    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (clerkIsLoaded && clerkUserIsLoaded) return;

    const timeout = setTimeout(
      () => setClerkLoadTimedOut(true),
      CLERK_LOAD_TIMEOUT_MS,
    );
    return () => clearTimeout(timeout);
  }, [clerkIsLoaded, clerkUserIsLoaded]);

  useEffect(() => {
    if (!clerkIsLoaded || clerkIsSignedIn !== false) return;

    SecureStore.deleteItemAsync(OFFLINE_USER_KEY)
      .then(() => setCachedUser(null))
      .catch((error: unknown) => {
        console.error("Could not clear the signed-out offline user:", error);
      });
  }, [clerkIsLoaded, clerkIsSignedIn]);

  const clerkUserId = clerkUser?.id;
  // const users = usestate[name , setName]
  const clerkFirstName = clerkUser?.firstName || "User";
  const clerkLastName = clerkUser?.lastName || "";
  const clerkFullName =
    clerkUser?.fullName || clerkUser?.firstName || "User";
  const clerkEmail = clerkUser?.primaryEmailAddress?.emailAddress;
  const clerkCreatedAt = clerkUser?.createdAt?.toISOString() ?? null;

  const clerkAppUser: AppUser | null = clerkUser
    ? {
        id: clerkUser.id,
        firstName: clerkFirstName,
        lastName: clerkLastName,
        fullName: clerkFullName,
        primaryEmailAddress: clerkEmail
          ? { emailAddress: clerkEmail }
          : undefined,
        hasImage: Boolean(clerkUser.hasImage),
        imageUrl: clerkUser.imageUrl,
        createdAt: clerkCreatedAt,
        update: (data: any) => clerkUser.update(data),
      }
    : null;

  useEffect(() => {
    if (!clerkIsSignedIn || !clerkUserId) return;

    const offlineProfile: AppUser = {
      id: clerkUserId,
      firstName: clerkFirstName,
      lastName: clerkLastName,
      fullName: clerkFullName,
      createdAt: clerkCreatedAt,
      primaryEmailAddress: clerkEmail
        ? { emailAddress: clerkEmail }
        : undefined,
    };

    SecureStore.setItemAsync(OFFLINE_USER_KEY, JSON.stringify(offlineProfile))
      .then(() => setCachedUser(offlineProfile))
      .catch((error: unknown) => {
        console.error("Could not save the offline user:", error);
      });
  }, [
    clerkIsSignedIn,
    clerkUserId,
    clerkFirstName,
    clerkLastName,
    clerkFullName,
    clerkEmail,
    clerkCreatedAt,
  ]);

  const signOut = async () => {
    if (clerkIsSignedIn) {
      await clerkSignOut();
    }
    setCachedUser(null);
    await SecureStore.deleteItemAsync(OFFLINE_USER_KEY);
  };

  const useOfflineIdentity =
    !clerkIsLoaded &&
    clerkLoadTimedOut &&
    !clerkIsSignedIn &&
    cachedUser !== null;
  const user = clerkAppUser ?? (useOfflineIdentity ? cachedUser : null);
  const getSessionToken = useCallback(async () => {
    if (!clerkIsLoaded || !clerkIsSignedIn) return null;
    return getClerkSessionToken();
  }, [clerkIsLoaded, clerkIsSignedIn, getClerkSessionToken]);

  return (
    <AuthContext.Provider
      value={{
        isSignedIn: Boolean(clerkIsSignedIn || useOfflineIdentity),
        isLoaded:
          offlineUserLoaded &&
          ((clerkIsLoaded && clerkUserIsLoaded) || clerkLoadTimedOut),
        user,
        getSessionToken,
        signOut,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAppAuth() {
  return useContext(AuthContext);
}
