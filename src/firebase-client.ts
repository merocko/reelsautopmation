import { initializeApp } from "firebase/app";
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type User,
} from "firebase/auth";
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  getFirestore,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  type Unsubscribe,
} from "firebase/firestore";
import firebaseConfig from "../firebase-applet-config.json" with { type: "json" };

const app = initializeApp(firebaseConfig);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);

export enum OperationType {
  CREATE = "create",
  UPDATE = "update",
  DELETE = "delete",
  LIST = "list",
  GET = "get",
  WRITE = "write",
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: Array<{
      providerId?: string | null;
      email?: string | null;
    }>;
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null,
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error("Firestore Error: ", JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection(): Promise<void> {
  try {
    await getDocFromServer(doc(db, "test", "connection"));
  } catch (error) {
    if (error instanceof Error && error.message.includes("the client is offline")) {
      console.error("Please check your Firebase configuration.");
    }
  }
}

void testConnection();

const ALLOWED_PLATFORMS = new Set([
  "YouTube Shorts",
  "Instagram Reels",
  "Facebook Reels",
  "TikTok",
]);

export interface SavedClipItem {
  clipId: string;
  jobId: string;
  userId: string;
  file: string;
  start: number;
  end: number;
  score: number;
  hook: string;
  reason: string;
  title: string;
  hashtags: string[];
  url: string;
}

export interface SavedClipJob {
  jobId: string;
  userId: string;
  sourceType: "stream" | "upload";
  sourceLabel: string;
  topic: string;
  durationSeconds: number;
  clipCount: number;
  clipCountActual?: number;
  publishPlatforms: string[];
  state: string;
  message: string;
  error?: string;
  createdAt?: { seconds?: number; nanoseconds?: number } | null;
}

function clampInt(value: number, min: number, max: number): number {
  const rounded = Math.round(Number.isFinite(value) ? value : min);
  return Math.max(min, Math.min(max, rounded));
}

function sanitizeJobId(jobId: string): string {
  return jobId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 128);
}

async function ensureUserProfile(user: User): Promise<void> {
  if (!user.emailVerified) return;
  const userPath = `users/${user.uid}`;
  const userRef = doc(db, "users", user.uid);
  const displayName = (user.displayName || user.email || "Clipper User").slice(0, 120);
  const email = (user.email || "").slice(0, 254);

  try {
    const snap = await getDoc(userRef);
    if (!snap.exists()) {
      await setDoc(userRef, {
        uid: user.uid,
        displayName,
        email,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(userRef, {
        displayName,
        email,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, userPath);
  }
}

export async function signInWithGoogle(): Promise<User> {
  const provider = new GoogleAuthProvider();
  try {
    const result = await signInWithPopup(auth, provider);
    await ensureUserProfile(result.user);
    return result.user;
  } catch (error) {
    const code = (error as { code?: string })?.code ?? "";
    const message = error instanceof Error ? error.message : String(error);
    if (code === "auth/unauthorized-domain" || message.includes("auth/unauthorized-domain")) {
      throw new Error(
        `Domain "${window.location.hostname}" is not authorized for Firebase Sign-In. Add "${window.location.hostname}" in Firebase Console → Authentication → Settings → Authorized domains (project ${firebaseConfig.projectId}).`,
      );
    }
    throw error;
  }
}

export async function signOutUser(): Promise<void> {
  await signOut(auth);
}

export function subscribeAuthAndJobs(
  onUserChange: (user: User | null) => void,
  onJobsChange: (jobs: SavedClipJob[]) => void,
  onJobsError: (message: string) => void,
): () => void {
  let unsubscribeJobs: Unsubscribe | null = null;

  const unsubscribeAuth = onAuthStateChanged(auth, (user) => {
    if (unsubscribeJobs) {
      unsubscribeJobs();
      unsubscribeJobs = null;
    }

    onUserChange(user);
    if (!user) {
      onJobsChange([]);
      return;
    }

    void ensureUserProfile(user).catch((err) => {
      onJobsError(err instanceof Error ? err.message : String(err));
    });

    const q = query(
      collection(db, "clipJobs"),
      where("userId", "==", user.uid),
      limit(25),
    );

    unsubscribeJobs = onSnapshot(
      q,
      (snapshot) => {
        const items = snapshot.docs.map((docSnap) => docSnap.data() as SavedClipJob);
        items.sort((a, b) => (b.createdAt?.seconds ?? 0) - (a.createdAt?.seconds ?? 0));
        onJobsChange(items);
      },
      (error) => {
        try {
          handleFirestoreError(error, OperationType.LIST, "clipJobs");
        } catch (wrapped) {
          onJobsError(wrapped instanceof Error ? wrapped.message : String(wrapped));
        }
      },
    );
  });

  return () => {
    if (unsubscribeJobs) unsubscribeJobs();
    unsubscribeAuth();
  };
}

export async function createFirestoreJob(input: {
  jobId: string;
  sourceType: "stream" | "upload";
  sourceLabel: string;
  topic: string;
  durationSeconds: number;
  clipCount: number;
  publishPlatforms: string[];
  message: string;
}): Promise<void> {
  const user = auth.currentUser;
  if (!user || !user.emailVerified) return;

  const safeJobId = sanitizeJobId(input.jobId);
  if (!safeJobId) return;

  const jobPath = `clipJobs/${safeJobId}`;
  const payload = {
    jobId: safeJobId,
    userId: user.uid,
    sourceType: input.sourceType,
    sourceLabel: (input.sourceLabel || "Video").slice(0, 500),
    topic: (input.topic || "").slice(0, 200),
    durationSeconds: clampInt(input.durationSeconds, 0, 21600),
    clipCount: clampInt(input.clipCount, 1, 10),
    publishPlatforms: input.publishPlatforms
      .filter((p) => ALLOWED_PLATFORMS.has(p))
      .slice(0, 4),
    state: "queued",
    message: (input.message || "Waiting to start.").slice(0, 500),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };

  try {
    await setDoc(doc(db, "clipJobs", safeJobId), payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, jobPath);
  }
}

export async function syncFirestoreJobStatus(input: {
  jobId: string;
  state: string;
  message: string;
  error?: string | null;
  clips?: Array<{
    file: string;
    start: number;
    end: number;
    score: number;
    hook: string;
    reason: string;
    title: string;
    hashtags: string[];
    url: string;
  }>;
}): Promise<void> {
  const user = auth.currentUser;
  if (!user || !user.emailVerified) return;

  const safeJobId = sanitizeJobId(input.jobId);
  if (!safeJobId) return;

  const jobPath = `clipJobs/${safeJobId}`;
  const jobRef = doc(db, "clipJobs", safeJobId);

  try {
    const existingSnap = await getDoc(jobRef);
    if (!existingSnap.exists()) return;
    const existingData = existingSnap.data() as SavedClipJob;
    if (existingData.state === "completed" || existingData.state === "failed") {
      return;
    }

    const safeMessage = (input.message || "").slice(0, 500);
    if (input.state === "completed") {
      const clips = (input.clips ?? []).slice(0, 10);
      for (const clip of clips) {
        const clipId = clip.file.replace(/[^a-zA-Z0-9_.-]/g, "").slice(0, 128);
        if (!clipId) continue;
        const clipPath = `clipJobs/${safeJobId}/clips/${clipId}`;
        try {
          await setDoc(doc(db, "clipJobs", safeJobId, "clips", clipId), {
            clipId,
            jobId: safeJobId,
            userId: user.uid,
            file: clip.file.slice(0, 64),
            start: Math.max(0, Number(clip.start) || 0),
            end: Math.max(0.1, Number(clip.end) || 0.1),
            score: clampInt(clip.score, 0, 100),
            hook: (clip.hook || "").slice(0, 300),
            reason: (clip.reason || "").slice(0, 500),
            title: (clip.title || "Highlight").slice(0, 200),
            hashtags: (Array.isArray(clip.hashtags) ? clip.hashtags : [])
              .slice(0, 15)
              .map((tag) => String(tag).slice(0, 64)),
            url: (clip.url || "").slice(0, 500),
            createdAt: serverTimestamp(),
          });
        } catch (err) {
          handleFirestoreError(err, OperationType.CREATE, clipPath);
        }
      }

      await updateDoc(jobRef, {
        state: "completed",
        message: safeMessage,
        clipCountActual: clampInt(clips.length, 0, 10),
        updatedAt: serverTimestamp(),
      });
    } else if (input.state === "failed") {
      await updateDoc(jobRef, {
        state: "failed",
        message: safeMessage,
        error: (input.error || safeMessage || "The clip job failed.").slice(0, 1000),
        updatedAt: serverTimestamp(),
      });
    } else if (["queued", "capturing", "analyzing", "rendering"].includes(input.state)) {
      await updateDoc(jobRef, {
        state: input.state,
        message: safeMessage,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, jobPath);
  }
}

export async function loadSavedJobClips(jobId: string): Promise<SavedClipItem[]> {
  const user = auth.currentUser;
  if (!user) return [];

  const safeJobId = sanitizeJobId(jobId);
  const clipsPath = `clipJobs/${safeJobId}/clips`;
  try {
    const q = query(
      collection(db, "clipJobs", safeJobId, "clips"),
      where("userId", "==", user.uid),
    );
    const snapshot = await getDocs(q);
    return snapshot.docs
      .map((docSnap) => docSnap.data() as SavedClipItem)
      .sort((a, b) => a.start - b.start);
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, clipsPath);
  }
}

export async function deleteSavedJob(jobId: string): Promise<void> {
  const user = auth.currentUser;
  if (!user || !user.emailVerified) return;

  const safeJobId = sanitizeJobId(jobId);
  const clipsPath = `clipJobs/${safeJobId}/clips`;
  const jobPath = `clipJobs/${safeJobId}`;

  try {
    const q = query(
      collection(db, "clipJobs", safeJobId, "clips"),
      where("userId", "==", user.uid),
    );
    const clipsSnap = await getDocs(q);
    for (const clipDoc of clipsSnap.docs) {
      await deleteDoc(clipDoc.ref);
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, clipsPath);
  }

  try {
    await deleteDoc(doc(db, "clipJobs", safeJobId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, jobPath);
  }
}

declare global {
  interface Window {
    ClipperFirebase?: {
      signInWithGoogle: typeof signInWithGoogle;
      signOutUser: typeof signOutUser;
      subscribeAuthAndJobs: typeof subscribeAuthAndJobs;
      createFirestoreJob: typeof createFirestoreJob;
      syncFirestoreJobStatus: typeof syncFirestoreJobStatus;
      loadSavedJobClips: typeof loadSavedJobClips;
      deleteSavedJob: typeof deleteSavedJob;
    };
  }
}

window.ClipperFirebase = {
  signInWithGoogle,
  signOutUser,
  subscribeAuthAndJobs,
  createFirestoreJob,
  syncFirestoreJobStatus,
  loadSavedJobClips,
  deleteSavedJob,
};
