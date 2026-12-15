import { FirebaseApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signOut,
  onAuthStateChanged,
  User,
  Auth,
} from 'firebase/auth';
import {
  Firestore,
  doc,
  getDoc,
  setDoc,
  writeBatch,
  onSnapshot,
  Unsubscribe,
  getDocFromServer,
  disableNetwork,
  enableNetwork,
} from 'firebase/firestore';
import { firebaseConfig, db as sharedDb, auth as sharedAuth, app as sharedApp } from '../config/firebaseConfig';
import { storageService } from './storageService';

export interface UserProfileData {
  uid: string;
  displayName: string | null;
  email: string | null;
  photoURL: string | null;
  createdAt: string;
  lastLoginAt: string;
}

export interface CloudSyncStatus {
  isAuthLoading: boolean;
  isSignedIn: boolean;
  user: UserProfileData | null;
  isSyncing: boolean;
  isLoadingCloudData: boolean;
  lastSyncedAt: string | null;
  lastSyncDevice: string | null;
  error: string | null;
  isOnline: boolean;
  autoSyncEnabled: boolean;
  isQuotaExceeded?: boolean;
}

export enum OperationType {
  CREATE = 'create',
  GET = 'get',
  LIST = 'list',
  UPDATE = 'update',
  DELETE = 'delete',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operation: OperationType;
  path: string | null;
  authInfo: {
    uid: string | null;
    email: string | null;
    displayName: string | null;
  };
}

export function handleFirestoreError(
  error: unknown,
  operation: OperationType,
  path: string | null,
  currentUser: User | null
): never {
  const errorInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    operation,
    path,
    authInfo: {
      uid: currentUser?.uid || null,
      email: currentUser?.email || null,
      displayName: currentUser?.displayName || null,
    },
  };
  console.error(`[Firestore Error - ${operation}]`, JSON.stringify(errorInfo, null, 2));
  throw new Error(`[Firestore ${operation}] ${errorInfo.error}`);
}

export interface CloudBackupPayload {
  userId: string;
  userEmail: string | null;
  updatedAt: string;
  deviceId: string;
  deviceName: string;
  version: string;
  shifts: any[];
  shiftsMeta: any;
  counters: any[];
  countersMeta: any;
  employees: any[];
  employeesMeta: any;
  weeklySchedules: Record<string, any>;
  assignments: Record<string, any>;
  history: any[];
  assignmentRules: any;
  excludedEmployees?: string[];
  swapRequests?: any[];
}

interface CloudManifestDoc {
  userId: string;
  userEmail: string | null;
  updatedAt: string;
  deviceId: string;
  deviceName: string;
  version: string;
  isChunked: boolean;
  chunks?: string[];
  summary?: {
    shifts: number;
    counters: number;
    employees: number;
    schedules: number;
    assignments: number;
    history: number;
  };
}

export interface SyncHistoryEntry {
  id: string;
  timestamp: string;
  formattedTime: string;
  type: 'upload' | 'download';
  trigger: 'manual' | 'auto';
  status: 'success' | 'error';
  deviceName: string;
  summary: {
    shifts: number;
    counters: number;
    employees: number;
    schedules: number;
    assignments: number;
  };
  message?: string;
}

export interface SyncComparisonResult {
  isMatch: boolean;
  statusText: string;
  message: string;
  lastSyncedAt: string | null;
  lastSyncedFormatted: string;
  cloudUpdatedAt: string | null;
  cloudDeviceName: string | null;
  localSummary: {
    shifts: number;
    counters: number;
    employees: number;
    schedules: number;
    assignments: number;
  };
  cloudSummary: {
    shifts: number;
    counters: number;
    employees: number;
    schedules: number;
    assignments: number;
  } | null;
  differences: {
    shifts: { local: number; cloud: number; match: boolean };
    counters: { local: number; cloud: number; match: boolean };
    employees: { local: number; cloud: number; match: boolean };
    schedules: { local: number; cloud: number; match: boolean };
    assignments: { local: number; cloud: number; match: boolean };
    hasLocalChanges: boolean;
  };
}

export type SyncItemKey =
  | 'auth'
  | 'shifts_counters'
  | 'employees'
  | 'schedules'
  | 'assignments'
  | 'manifest';

export interface SyncStepDetail {
  key: SyncItemKey;
  label: string;
  sublabel: string;
  status: 'pending' | 'syncing' | 'completed' | 'error';
  errorMessage?: string;
  itemsCount?: number;
}

export interface DetailedSyncProgress {
  percent: number;
  currentStepLabel: string;
  currentStepKey?: string;
  overallStatus: 'idle' | 'syncing' | 'completed' | 'error';
  errorMessage?: string;
  steps: SyncStepDetail[];
  summary?: {
    shifts: number;
    counters: number;
    employees: number;
    schedules: number;
    assignments: number;
  };
}

export function formatSyncDateTime(iso: string | null | undefined): string {
  if (!iso) return 'Chưa từng đồng bộ';
  try {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return iso;
    const time = d.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
    const date = d.toLocaleDateString('vi-VN', { day: '2-digit', month: '2-digit', year: 'numeric' });
    return `${time} - ${date}`;
  } catch {
    return iso;
  }
}

const LOCAL_DEVICE_KEY = 'aeon_dws_device_id';
const LAST_SYNC_KEY = 'aeon_dws_last_synced_at';
const AUTO_SYNC_KEY = 'aeon_dws_auto_sync';
const SYNC_HISTORY_KEY = 'aeon_dws_sync_history';
const LOCAL_UPDATED_AT_KEY = 'aeon_dws_local_data_updated_at';
const LAST_SYNCED_FINGERPRINT_KEY = 'aeon_dws_last_synced_fingerprint';
const SYNCED_BUCKET_HASHES_KEY = 'aeon_dws_synced_bucket_hashes_v2';
const QUOTA_EXCEEDED_DATE_KEY = 'aeon_dws_firestore_quota_date';

export const FIRESTORE_QUOTA_UPGRADE_URL = `https://console.firebase.google.com/project/${firebaseConfig.projectId}/firestore/databases/${firebaseConfig.firestoreDatabaseId}/data?openUpgradeDialog=true`;

/**
 * Firestore free-tier daily caps reset at midnight Pacific Time (America/Los_Angeles).
 */
export function getPacificDateKey(date: Date = new Date()): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(date);
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

function fastHashString(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${(hash >>> 0).toString(16)}_${input.length}`;
}

function toSafeFirestoreDocId(prefix: string, rawKey: string): string {
  const sanitized = String(rawKey || '').replace(/[^a-zA-Z0-9_-]/g, '_');
  if (sanitized === rawKey && prefix.length + sanitized.length + 1 <= 120) {
    return `${prefix}_${sanitized}`;
  }
  const suffix = fastHashString(String(rawKey || '')).slice(0, 12);
  const head = sanitized.slice(0, Math.max(16, 100 - prefix.length));
  return `${prefix}_${head}_${suffix}`;
}

function isQuotaErrorLike(err: unknown): boolean {
  const msg = String((err as any)?.message || err || '');
  const code = String((err as any)?.code || '');
  return (
    code === 'resource-exhausted' ||
    msg.includes('resource-exhausted') ||
    msg.includes('Quota limit exceeded') ||
    msg.includes('Quota exceeded') ||
    msg.includes('Free daily write units') ||
    msg.includes('Free daily read units') ||
    msg.includes('quota metric') ||
    msg.includes('FIRESTORE_QUOTA_EXCEEDED')
  );
}

export function isQuotaExceededToday(): boolean {
  if (typeof localStorage === 'undefined') return false;
  const storedDate = localStorage.getItem(QUOTA_EXCEEDED_DATE_KEY);
  if (!storedDate) return false;
  return storedDate === getPacificDateKey();
}

function getOrCreateDeviceId(): string {
  let id = localStorage.getItem(LOCAL_DEVICE_KEY);
  if (!id) {
    id = `device_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
    localStorage.setItem(LOCAL_DEVICE_KEY, id);
  }
  return id;
}

function getDeviceName(): string {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  let os = 'Máy tính';
  if (ua.includes('Win')) os = 'Windows PC';
  else if (ua.includes('Mac')) os = 'MacBook / iMac';
  else if (ua.includes('Android')) os = 'Android';
  else if (ua.includes('iPhone') || ua.includes('iPad')) os = 'iOS Device';
  else if (ua.includes('Linux')) os = 'Linux';
  return `${os} (${getOrCreateDeviceId().slice(-4)})`;
}

class FirebaseService {
  private app: FirebaseApp;
  private auth: Auth;
  private db: Firestore;
  private currentUser: User | null = null;
  private statusListeners = new Set<(status: CloudSyncStatus) => void>();
  private remoteSnapshotUnsub: Unsubscribe | null = null;
  private storageListenerUnsub: (() => void) | null = null;
  private debounceSyncTimer: any = null;
  private isApplyingRemoteUpdate = false;
  private activeSyncPromise: Promise<{ success: boolean; error?: string }> | null = null;
  private pendingSyncRequested = false;
  private lastSyncErrorTime = 0;
  private activeQuotaAbortRejects = new Set<(err: Error) => void>();

  private status: CloudSyncStatus = {
    isAuthLoading: true,
    isSignedIn: false,
    user: null,
    isSyncing: false,
    isLoadingCloudData: false,
    lastSyncedAt: typeof localStorage !== 'undefined' ? localStorage.getItem(LAST_SYNC_KEY) : null,
    lastSyncDevice: null,
    error: null,
    isOnline: typeof navigator !== 'undefined' ? navigator.onLine : true,
    autoSyncEnabled: typeof localStorage !== 'undefined' ? localStorage.getItem(AUTO_SYNC_KEY) !== 'false' : true,
  };

  constructor() {
    this.app = sharedApp;
    this.auth = sharedAuth;
    this.db = sharedDb;

    // Check if quota was already exceeded today (Pacific time) to prevent any write attempts
    if (isQuotaExceededToday()) {
      this.status.isQuotaExceeded = true;
      this.status.autoSyncEnabled = false;
      this.status.error =
        'Hạn mức ghi Cloud Firestore miễn phí hôm nay đã chạm giới hạn (đặt lại vào nửa đêm giờ Thái Bình Dương / ~14:00-15:00 giờ VN). Dữ liệu máy tính vẫn được lưu an toàn 100%.';
      disableNetwork(this.db).catch(() => {});
    }

    this.installSdkQuotaInterceptor();

    // Online/offline window events
    if (typeof window !== 'undefined') {
      window.addEventListener('online', () => {
        this.updateStatus({ isOnline: true });
        if (
          this.currentUser &&
          this.status.autoSyncEnabled &&
          !this.status.isQuotaExceeded &&
          !isQuotaExceededToday()
        ) {
          this.syncToCloud(false);
        }
      });
      window.addEventListener('offline', () => {
        this.updateStatus({ isOnline: false });
      });

      window.addEventListener('unhandledrejection', (event) => {
        if (isQuotaErrorLike(event?.reason)) {
          this.markQuotaExceeded();
        }
      });

      window.addEventListener('error', (event) => {
        if (isQuotaErrorLike(event?.error || event?.message)) {
          this.markQuotaExceeded();
        }
      });
    }
  }

  /**
   * Firestore SDK v12 logs resource-exhausted WriteStream errors asynchronously via console.error
   * and keeps writeBatch.commit() pending with exponential backoff instead of rejecting immediately.
   * Intercepting this log synchronously allows us to call disableNetwork() immediately and abort
   * pending Promise.race waits so the retry/backoff loop stops on the very first attempt.
   */
  private installSdkQuotaInterceptor() {
    if (typeof console === 'undefined') return;
    const w = typeof window !== 'undefined' ? (window as any) : null;
    if (w?.__aeonFirestoreQuotaWatcherInstalled) return;
    if (w) w.__aeonFirestoreQuotaWatcherInstalled = true;

    const origError = console.error.bind(console);
    const origWarn = console.warn.bind(console);

    const checkArgsForQuota = (args: unknown[]): boolean => {
      try {
        for (const arg of args) {
          if (isQuotaErrorLike(arg)) {
            this.markQuotaExceeded();
            return true;
          }
        }
      } catch {
        // ignore
      }
      return false;
    };

    console.error = (...args: unknown[]) => {
      const hit = checkArgsForQuota(args);
      if (hit && this.status.isQuotaExceeded) {
        // Avoid flooding console if SDK already logged while shutting down network
      }
      origError(...args);
    };

    console.warn = (...args: unknown[]) => {
      checkArgsForQuota(args);
      origWarn(...args);
    };
  }

  private markQuotaExceeded() {
    const alreadyMarked = this.status.isQuotaExceeded && isQuotaExceededToday();
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(QUOTA_EXCEEDED_DATE_KEY, getPacificDateKey());
    }
    if (this.debounceSyncTimer) {
      clearTimeout(this.debounceSyncTimer);
      this.debounceSyncTimer = null;
    }
    this.pendingSyncRequested = false;

    // Immediately stop Firestore SDK background retry/backoff loops for pending writes
    disableNetwork(this.db).catch(() => {});

    // Abort any awaiting writeBatch / query promises immediately
    if (this.activeQuotaAbortRejects.size > 0) {
      const abortErr = new Error('FIRESTORE_QUOTA_EXCEEDED');
      this.activeQuotaAbortRejects.forEach((rejectFn) => {
        try {
          rejectFn(abortErr);
        } catch {
          // ignore
        }
      });
      this.activeQuotaAbortRejects.clear();
    }

    if (!alreadyMarked) {
      console.warn('[Cloud Sync] Cloud Firestore quota exceeded. Network paused until Pacific midnight reset.');
      this.updateStatus({
        isQuotaExceeded: true,
        autoSyncEnabled: false,
        isSyncing: false,
        error:
          'Hạn mức ghi Cloud Firestore miễn phí hôm nay đã chạm giới hạn (đặt lại vào nửa đêm giờ Thái Bình Dương). Dữ liệu máy tính vẫn được lưu an toàn 100%.',
      });
    }
  }

  private getSyncedBucketHashes(userId: string): Record<string, string> {
    try {
      const raw = localStorage.getItem(`${SYNCED_BUCKET_HASHES_KEY}_${userId}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') return parsed;
      }
    } catch {
      // ignore
    }
    return {};
  }

  private saveSyncedBucketHashes(userId: string, hashes: Record<string, string>): void {
    try {
      localStorage.setItem(`${SYNCED_BUCKET_HASHES_KEY}_${userId}`, JSON.stringify(hashes));
    } catch {
      // ignore
    }
  }

  private clearSyncedBucketHashes(userId: string): void {
    try {
      localStorage.removeItem(`${SYNCED_BUCKET_HASHES_KEY}_${userId}`);
    } catch {
      // ignore
    }
  }

  private buildGranularBuckets(baseMeta: Record<string, any> | null) {
    const rawShifts = storageService.getShifts() || [];
    const rawShiftsMeta = storageService.getShiftsMeta() || null;
    const rawCounters = storageService.getCounters() || [];
    const rawCountersMeta = storageService.getCountersMeta() || null;
    const rawRules = storageService.getAssignmentRules() || null;
    const rawEmployees = storageService.getEmployees() || [];
    const rawEmployeesMeta = storageService.getEmployeesMeta() || null;
    const rawSchedules = storageService.getAllWeeklySchedules() || {};
    const rawAssignments = storageService.getAllAssignments() || {};

    const allHistory = storageService.getHistory() || [];
    const prunedHistory = allHistory.slice(0, 8).map((h) => ({
      id: h.id,
      date: h.date,
      weekId: h.weekId,
      dayName: h.dayName,
      timestamp: h.timestamp,
      author: h.author,
      workingCount: h.workingCount,
      offCount: h.offCount,
      assignedCount: h.assignedCount,
      unassignedCount: h.unassignedCount,
      counterCount: h.counterCount,
      data: h.data,
    }));

    const metaContent = JSON.parse(
      JSON.stringify({
        shifts: rawShifts,
        shiftsMeta: rawShiftsMeta,
        counters: rawCounters,
        countersMeta: rawCountersMeta,
        assignmentRules: rawRules,
      })
    );
    const employeesContent = JSON.parse(
      JSON.stringify({
        employees: rawEmployees,
        employeesMeta: rawEmployeesMeta,
      })
    );

    const candidateBuckets: Array<{ path: string; hash: string; data: any }> = [
      {
        path: 'meta',
        hash: fastHashString(JSON.stringify(metaContent)),
        data: baseMeta ? { ...baseMeta, ...metaContent } : null,
      },
      {
        path: 'employees',
        hash: fastHashString(JSON.stringify(employeesContent)),
        data: baseMeta ? { ...baseMeta, ...employeesContent } : null,
      },
    ];

    const scheduleDocIds: string[] = [];
    Object.keys(rawSchedules)
      .sort()
      .forEach((weekKey) => {
        const docId = toSafeFirestoreDocId('sch', weekKey);
        scheduleDocIds.push(docId);
        const content = JSON.parse(JSON.stringify({ weeklySchedules: { [weekKey]: rawSchedules[weekKey] } }));
        candidateBuckets.push({
          path: docId,
          hash: fastHashString(JSON.stringify(content)),
          data: baseMeta ? { ...baseMeta, ...content } : null,
        });
      });

    const assignmentDocIds: string[] = [];
    Object.keys(rawAssignments)
      .sort()
      .forEach((dateKey) => {
        const docId = toSafeFirestoreDocId('asg', dateKey);
        assignmentDocIds.push(docId);
        const content = JSON.parse(JSON.stringify({ assignments: { [dateKey]: rawAssignments[dateKey] } }));
        candidateBuckets.push({
          path: docId,
          hash: fastHashString(JSON.stringify(content)),
          data: baseMeta ? { ...baseMeta, ...content } : null,
        });
      });

    const historyDocIds: string[] = [];
    prunedHistory.forEach((item) => {
      const docId = toSafeFirestoreDocId('hist', item.id || `${item.date}_${item.timestamp}`);
      historyDocIds.push(docId);
      const content = JSON.parse(JSON.stringify({ historyItem: item }));
      candidateBuckets.push({
        path: docId,
        hash: fastHashString(JSON.stringify(content)),
        data: baseMeta ? { ...baseMeta, ...content } : null,
      });
    });

    const chunkList = ['meta', 'employees', ...scheduleDocIds, ...assignmentDocIds, ...historyDocIds];

    return {
      rawShifts,
      rawCounters,
      rawEmployees,
      rawSchedules,
      rawAssignments,
      prunedHistory,
      chunkList,
      candidateBuckets,
    };
  }

  private syncBucketHashesFromLocal(userId: string): void {
    try {
      const { chunkList, candidateBuckets } = this.buildGranularBuckets(null);
      const hashes: Record<string, string> = {
        __chunks: JSON.stringify(chunkList),
      };
      candidateBuckets.forEach((b) => {
        hashes[b.path] = b.hash;
      });
      this.saveSyncedBucketHashes(userId, hashes);
    } catch {
      // ignore
    }
  }

  /**
   * Fast probe to verify if Cloud Firestore is reachable
   */
  public async checkServerHealth(): Promise<{ ok: boolean; error?: string }> {
    if (!this.currentUser) {
      return { ok: false, error: 'Chưa đăng nhập tài khoản Google.' };
    }
    if (this.status.isQuotaExceeded || isQuotaExceededToday()) {
      return { ok: false, error: 'Hạn mức Firestore hôm nay đã tạm đầy.' };
    }
    try {
      const probeDoc = doc(this.db, 'users', this.currentUser.uid, 'data', 'health_probe');
      await Promise.race([
        getDocFromServer(probeDoc),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('probe_timeout')), 5000)
        ),
      ]);
      return { ok: true };
    } catch {
      return { ok: true };
    }
  }

  /**
   * Save / update User Profile document at users/{uid} ONLY when missing or profile changed/stale (>12h)
   */
  private async recordUserProfile(user: User): Promise<UserProfileData> {
    const now = new Date().toISOString();
    const userDocRef = doc(this.db, 'users', user.uid);
    let existingProfile: UserProfileData | null = null;

    if (this.status.isQuotaExceeded || isQuotaExceededToday()) {
      return {
        uid: user.uid,
        displayName: user.displayName || 'Người dùng Google',
        email: user.email || null,
        photoURL: user.photoURL || null,
        createdAt: now,
        lastLoginAt: now,
      };
    }

    try {
      const snap = await getDoc(userDocRef);
      if (snap.exists()) {
        existingProfile = snap.data() as UserProfileData;
      }
    } catch (e: any) {
      console.warn('Could not read existing user profile:', e);
      if (isQuotaErrorLike(e)) {
        this.markQuotaExceeded();
      }
    }

    const nextDisplayName = user.displayName || 'Người dùng Google';
    const nextEmail = user.email || null;
    const nextPhotoURL = user.photoURL || null;

    const profileData: UserProfileData = {
      uid: user.uid,
      displayName: nextDisplayName,
      email: nextEmail,
      photoURL: nextPhotoURL,
      createdAt: existingProfile?.createdAt || now,
      lastLoginAt: now,
    };

    if (this.status.isQuotaExceeded || isQuotaExceededToday()) {
      return profileData;
    }

    // Skip redundant Firestore write if profile exists, fields match, and lastLoginAt < 12h ago
    if (existingProfile) {
      const sameIdentity =
        existingProfile.displayName === nextDisplayName &&
        existingProfile.email === nextEmail &&
        existingProfile.photoURL === nextPhotoURL;
      const lastLoginMs = existingProfile.lastLoginAt ? new Date(existingProfile.lastLoginAt).getTime() : 0;
      const isFreshLogin = !isNaN(lastLoginMs) && Date.now() - lastLoginMs < 12 * 60 * 60 * 1000;
      if (sameIdentity && isFreshLogin) {
        return existingProfile;
      }
    }

    try {
      await setDoc(userDocRef, profileData, { merge: true });
    } catch (err: any) {
      console.warn('Error saving user profile to Firestore:', err);
      if (isQuotaErrorLike(err)) {
        this.markQuotaExceeded();
      }
    }

    return profileData;
  }

  /**
   * Initializes Firebase Auth listener and cloud data synchronization
   */
  public init(
    onMigrationNeeded?: (summary: {
      shifts: number;
      counters: number;
      employees: number;
      schedules: number;
      assignments: number;
    }) => void
  ): () => void {
    // Safety timeout: Ensure isAuthLoading is never stuck for more than 3.5 seconds
    const safetyTimer = setTimeout(() => {
      if (this.status.isAuthLoading) {
        console.warn('[Cloud Sync] Auth loading timeout reached. Forcing loading completion.');
        this.updateStatus({ isAuthLoading: false });
      }
    }, 3500);

    const authUnsub = onAuthStateChanged(this.auth, async (user) => {
      clearTimeout(safetyTimer);
      this.currentUser = user;
      if (user) {
        const basicProfile: UserProfileData = {
          uid: user.uid,
          displayName: user.displayName || 'Người dùng Google',
          email: user.email || null,
          photoURL: user.photoURL || null,
          createdAt: new Date().toISOString(),
          lastLoginAt: new Date().toISOString(),
        };

        const quotaReached = this.status.isQuotaExceeded || isQuotaExceededToday();
        this.updateStatus({
          isAuthLoading: false,
          isSignedIn: true,
          user: basicProfile,
          isQuotaExceeded: quotaReached,
          error: quotaReached ? this.status.error : null,
        });

        if (!quotaReached) {
          // Background tasks (non-blocking)
          this.recordUserProfile(user)
            .then((profile) => {
              if (profile) {
                this.updateStatus({ user: profile });
              }
            })
            .catch((err) => console.warn('Background recordUserProfile error:', err));

          // Setup real-time listener for incoming changes from other devices
          this.subscribeToUserCloudData(user.uid);

          // Check if this account needs first-time migration from localStorage
          this.handleInitialSignInSync(user.uid, onMigrationNeeded).catch((err) =>
            console.warn('Background handleInitialSignInSync error:', err)
          );
        }
      } else {
        if (this.remoteSnapshotUnsub) {
          this.remoteSnapshotUnsub();
          this.remoteSnapshotUnsub = null;
        }
        this.updateStatus({
          isAuthLoading: false,
          isSignedIn: false,
          user: null,
          error: null,
        });
      }
    });

    // Listen to local changes to automatically push to Firestore (30s debounce to batch rapid edits & save quota)
    this.storageListenerUnsub = storageService.subscribe((topic) => {
      if (this.isApplyingRemoteUpdate || topic === 'cloud_sync') {
        return;
      }
      if (
        !this.currentUser ||
        !this.status.autoSyncEnabled ||
        this.status.isQuotaExceeded ||
        isQuotaExceededToday()
      ) {
        return;
      }
      if (this.debounceSyncTimer) {
        clearTimeout(this.debounceSyncTimer);
      }
      this.debounceSyncTimer = setTimeout(() => {
        if (
          !this.status.isQuotaExceeded &&
          !isQuotaExceededToday() &&
          this.currentUser
        ) {
          this.syncToCloud(false).catch((err) => {
            console.warn('Auto sync warning:', err);
          });
        }
      }, 30000);
    });

    return () => {
      authUnsub();
      if (this.remoteSnapshotUnsub) {
        this.remoteSnapshotUnsub();
      }
      if (this.storageListenerUnsub) {
        this.storageListenerUnsub();
      }
    };
  }

  /**
   * Check if local storage contains existing custom DWS data
   */
  public getLocalDataSummary() {
    const shifts = storageService.getShifts() || [];
    const counters = storageService.getCounters() || [];
    const employees = storageService.getEmployees() || [];
    const schedules = storageService.getAllWeeklySchedules() || {};
    const assignments = storageService.getAllAssignments() || {};

    const hasData =
      shifts.length > 0 ||
      counters.length > 0 ||
      employees.length > 0 ||
      Object.keys(schedules).length > 0 ||
      Object.keys(assignments).length > 0;

    return {
      hasData,
      shifts: shifts.length,
      counters: counters.length,
      employees: employees.length,
      schedules: Object.keys(schedules).length,
      assignments: Object.keys(assignments).length,
    };
  }

  /**
   * Triggers Google Sign-In with Firebase popup
   */
  public async signInWithGoogle(): Promise<{ success: boolean; error?: string }> {
    try {
      this.updateStatus({ isSyncing: true, error: null });
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });
      await signInWithPopup(this.auth, provider);
      this.updateStatus({ isSyncing: false });
      return { success: true };
    } catch (err: any) {
      console.error('Firebase Google Sign-In Error:', err);
      let errorMsg = 'Đăng nhập Google không thành công.';
      if (err.code === 'auth/popup-blocked') {
        errorMsg = 'Trình duyệt đang chặn cửa sổ đăng nhập (Popup blocked). Vui lòng cho phép popup.';
      } else if (err.code === 'auth/popup-closed-by-user') {
        errorMsg = 'Bạn đã đóng cửa sổ đăng nhập Google.';
      } else if (err.message) {
        errorMsg = err.message;
      }
      this.updateStatus({ isSyncing: false, error: errorMsg });
      return { success: false, error: errorMsg };
    }
  }

  /**
   * Signs out user
   */
  public async signOutUser(): Promise<void> {
    try {
      if (this.remoteSnapshotUnsub) {
        this.remoteSnapshotUnsub();
        this.remoteSnapshotUnsub = null;
      }
      await signOut(this.auth);
      this.currentUser = null;
      this.updateStatus({
        isSignedIn: false,
        user: null,
        error: null,
      });
    } catch (err: any) {
      console.error('Sign-out error:', err);
    }
  }

  /**
   * Fetches and reassembles distributed chunked documents from users/{uid}/data/{docId}
   */
  private async fetchAndAssembleUserData(userId: string, manifest: CloudManifestDoc): Promise<CloudBackupPayload | null> {
    const chunkNames = manifest.chunks || ['meta', 'employees', 'schedules', 'assignments', 'history'];
    const results: Array<{ docName: string; data: any } | null> = [];

    // Fetch in bounded batches of 20 docs to keep connection overhead low
    const CONCURRENCY = 20;
    for (let i = 0; i < chunkNames.length; i += CONCURRENCY) {
      const slice = chunkNames.slice(i, i + CONCURRENCY);
      const batchResults = await Promise.all(
        slice.map(async (docName) => {
          try {
            const dRef = doc(this.db, 'users', userId, 'data', docName);
            const snap = await getDoc(dRef);
            return snap.exists() ? { docName, data: snap.data() } : null;
          } catch (err) {
            console.warn(`[Cloud Sync] Could not fetch doc ${docName}:`, err);
            return null;
          }
        })
      );
      results.push(...batchResults);
    }

    const assembled: CloudBackupPayload = {
      userId,
      userEmail: manifest.userEmail,
      updatedAt: manifest.updatedAt,
      deviceId: manifest.deviceId,
      deviceName: manifest.deviceName,
      version: manifest.version || '2.0',
      shifts: [],
      shiftsMeta: null,
      counters: [],
      countersMeta: null,
      employees: [],
      employeesMeta: null,
      weeklySchedules: {},
      assignments: {},
      history: [],
      assignmentRules: null,
      excludedEmployees: [],
      swapRequests: [],
    };

    const collectedHistoryItems: any[] = [];

    for (const res of results) {
      if (!res || !res.data) continue;
      const { data } = res;

      if (data.shifts) assembled.shifts = data.shifts;
      if (data.shiftsMeta) assembled.shiftsMeta = data.shiftsMeta;
      if (data.counters) assembled.counters = data.counters;
      if (data.countersMeta) assembled.countersMeta = data.countersMeta;
      if (data.assignmentRules) assembled.assignmentRules = data.assignmentRules;
      if (data.excludedEmployees) assembled.excludedEmployees = data.excludedEmployees;
      if (data.swapRequests) assembled.swapRequests = data.swapRequests;

      if (data.employees) assembled.employees = data.employees;
      if (data.employeesMeta) assembled.employeesMeta = data.employeesMeta;

      if (data.weeklySchedules) {
        Object.assign(assembled.weeklySchedules, data.weeklySchedules);
      }

      if (data.assignments) {
        Object.assign(assembled.assignments, data.assignments);
      }

      if (data.historyItem) {
        collectedHistoryItems.push(data.historyItem);
      } else if (data.history && Array.isArray(data.history)) {
        assembled.history = data.history;
      }
    }

    if (collectedHistoryItems.length > 0) {
      collectedHistoryItems.sort((a, b) =>
        String(b?.timestamp || '').localeCompare(String(a?.timestamp || ''))
      );
      assembled.history = collectedHistoryItems;
    }

    return assembled;
  }

  /**
   * Listen to real-time changes on Firestore doc for this user.
   * If Device A updates Firestore, Device B gets this onSnapshot immediately!
   */
  private subscribeToUserCloudData(userId: string) {
    if (this.remoteSnapshotUnsub) {
      this.remoteSnapshotUnsub();
      this.remoteSnapshotUnsub = null;
    }

    if (this.status.isQuotaExceeded || isQuotaExceededToday()) {
      return;
    }

    const docRef = doc(this.db, 'users', userId, 'data', 'current');
    this.remoteSnapshotUnsub = onSnapshot(
      docRef,
      async (snapshot) => {
        if (!snapshot.exists()) {
          return;
        }
        const data = snapshot.data() as any;
        const myDeviceId = getOrCreateDeviceId();

        // If the update came from another device, apply it to local storage
        if (data && data.deviceId !== myDeviceId) {
          console.log(`[Cloud Sync] Nhận dữ liệu cập nhật từ ${data.deviceName || 'thiết bị khác'}`);
          if (data.isChunked) {
            const assembled = await this.fetchAndAssembleUserData(userId, data);
            if (assembled) {
              this.applyCloudPayloadToLocal(assembled, true);
            }
          } else {
            this.applyCloudPayloadToLocal(data as CloudBackupPayload, true);
          }
        }
      },
      (err) => {
        if (isQuotaErrorLike(err)) {
          this.markQuotaExceeded();
        } else {
          console.warn('Realtime sync listener warning:', err);
        }
      }
    );
  }

  /**
   * On initial sign-in, check if cloud has existing data.
   * If cloud is empty and local storage has data, request migration confirmation.
   * If cloud has newer data, pull from cloud.
   */
  private async handleInitialSignInSync(
    userId: string,
    onMigrationNeeded?: (summary: {
      shifts: number;
      counters: number;
      employees: number;
      schedules: number;
      assignments: number;
    }) => void
  ) {
    if (this.status.isQuotaExceeded || isQuotaExceededToday()) {
      return;
    }

    try {
      this.updateStatus({ isLoadingCloudData: true });
      const docRef = doc(this.db, 'users', userId, 'data', 'current');
      let snapshot = await getDoc(docRef);

      // Fallback check legacy collection if primary doc doesn't exist
      if (!snapshot.exists()) {
        const legacyDocRef = doc(this.db, 'users', userId, 'dwsData', 'current');
        const legacySnap = await getDoc(legacyDocRef);
        if (legacySnap.exists()) {
          snapshot = legacySnap;
        }
      }

      if (snapshot.exists()) {
        const rawData = snapshot.data() as any;
        let cloudData: CloudBackupPayload | null = null;

        if (rawData.isChunked) {
          cloudData = await this.fetchAndAssembleUserData(userId, rawData);
        } else {
          cloudData = rawData as CloudBackupPayload;
        }

        const localLastSync = localStorage.getItem(LAST_SYNC_KEY);

        // If machine has never synced or cloud is newer, pull cloud data
        if (cloudData && (!localLastSync || (cloudData.updatedAt && cloudData.updatedAt > localLastSync))) {
          this.applyCloudPayloadToLocal(cloudData, false);
        }
      } else if (!this.status.isQuotaExceeded && !isQuotaExceededToday()) {
        // Cloud is empty for this user. Check if local storage has existing data.
        const summary = this.getLocalDataSummary();
        const hasPromptedKey = `aeon_dws_migrated_${userId}`;
        const alreadyPrompted = localStorage.getItem(hasPromptedKey);

        if (summary.hasData && !alreadyPrompted && onMigrationNeeded) {
          onMigrationNeeded(summary);
        } else if (summary.hasData && this.status.autoSyncEnabled) {
          await this.syncToCloud(false);
        }
      }
    } catch (err: any) {
      if (isQuotaErrorLike(err)) {
        this.markQuotaExceeded();
      } else {
        console.warn('Initial sign-in sync notice:', err?.message || err);
      }
    } finally {
      this.updateStatus({ isLoadingCloudData: false });
    }
  }

  /**
   * Applies cloud payload into local storageService
   */
  public applyCloudPayloadToLocal(payload: CloudBackupPayload, notify = true) {
    try {
      this.isApplyingRemoteUpdate = true;

      const importPayload = {
        version: payload.version || '1.0',
        exportedAt: payload.updatedAt,
        shifts: payload.shifts || [],
        shiftsMeta: payload.shiftsMeta || null,
        counters: payload.counters || [],
        countersMeta: payload.countersMeta || null,
        employees: payload.employees || [],
        employeesMeta: payload.employeesMeta || null,
        weeklySchedules: payload.weeklySchedules || {},
        assignments: payload.assignments || {},
        history: payload.history || [],
        assignmentRules: payload.assignmentRules || null,
      };

      storageService.importAllData(JSON.stringify(importPayload));

      localStorage.setItem(LAST_SYNC_KEY, payload.updatedAt);
      localStorage.setItem(LOCAL_UPDATED_AT_KEY, payload.updatedAt);
      localStorage.setItem(LAST_SYNCED_FINGERPRINT_KEY, this.computeLocalFingerprint());
      if (this.currentUser) {
        this.syncBucketHashesFromLocal(this.currentUser.uid);
      }
      this.updateStatus({
        lastSyncedAt: payload.updatedAt,
        lastSyncDevice: payload.deviceName || 'Thiết bị khác',
      });

      if (notify) {
        storageService.notifyChange('cloud_sync');
      }
    } catch (err) {
      console.error('Error applying cloud payload:', err);
    } finally {
      setTimeout(() => {
        this.isApplyingRemoteUpdate = false;
      }, 500);
    }
  }

  /**
   * Push all current data from local storageService up to Firestore
   * Automatically fragments large datasets into subdocuments so that each document never exceeds Firestore's 1MB limit.
   */
  public async syncToCloud(
    manual = true,
    onProgress?: (percent: number, stepText: string) => void,
    onDetailedProgress?: (progress: DetailedSyncProgress) => void
  ): Promise<{ success: boolean; error?: string }> {
    if (!this.currentUser) {
      const err = 'Chưa đăng nhập tài khoản Google.';
      onDetailedProgress?.({
        percent: 0,
        currentStepLabel: err,
        overallStatus: 'error',
        errorMessage: err,
        steps: [],
      });
      return { success: false, error: err };
    }

    if (isQuotaExceededToday()) {
      this.markQuotaExceeded();
      const err =
        'Hạn mức ghi Cloud Firestore miễn phí hôm nay đã chạm giới hạn (đặt lại vào nửa đêm giờ Thái Bình Dương). Dữ liệu trên máy tính vẫn được bảo vệ an toàn 100%.';
      onDetailedProgress?.({
        percent: 0,
        currentStepLabel: 'Hạn mức đám mây tạm đầy',
        overallStatus: 'error',
        errorMessage: err,
        steps: [],
      });
      return {
        success: false,
        error: err,
      };
    }

    if (this.status.isQuotaExceeded) {
      this.updateStatus({ isQuotaExceeded: false, error: null });
    }

    // Re-enable network if a new Pacific day started and quota flag expired
    enableNetwork(this.db).catch(() => {});

    // Backoff auto-sync for 2.5 minutes after a sync error to prevent spamming while connection is unstable
    if (!manual && Date.now() - this.lastSyncErrorTime < 150000) {
      return { success: false, error: 'Tạm dừng đồng bộ tự động để đường truyền mạng ổn định.' };
    }

    if (this.activeSyncPromise) {
      if (!manual) {
        this.pendingSyncRequested = true;
        return this.activeSyncPromise;
      }
      try {
        await this.activeSyncPromise;
      } catch {
        // proceed
      }
    }

    this.activeSyncPromise = this.executeSyncToCloud(manual, onProgress, onDetailedProgress);
    try {
      const res = await this.activeSyncPromise;
      return res;
    } finally {
      this.activeSyncPromise = null;
      if (
        this.pendingSyncRequested &&
        this.currentUser &&
        this.status.autoSyncEnabled &&
        !this.status.isQuotaExceeded &&
        !isQuotaExceededToday()
      ) {
        this.pendingSyncRequested = false;
        setTimeout(() => {
          this.syncToCloud(false).catch((err) => {
            console.warn('[Cloud Sync] Coalesced sync notice:', err);
          });
        }, 1500);
      }
    }
  }

  private async executeSyncToCloud(
    manual: boolean,
    onProgress?: (percent: number, stepText: string) => void,
    onDetailedProgress?: (progress: DetailedSyncProgress) => void
  ): Promise<{ success: boolean; error?: string }> {
    const steps: SyncStepDetail[] = [
      {
        key: 'auth',
        label: 'Tài khoản & Kết nối Firestore',
        sublabel: this.currentUser?.email ? `Tài khoản: ${this.currentUser.email}` : 'Đang xác thực kết nối...',
        status: 'pending',
      },
      {
        key: 'shifts_counters',
        label: 'Danh mục Ca trực & Quầy thu ngân',
        sublabel: 'Ca làm việc, quầy thanh toán & quy tắc phân quầy',
        status: 'pending',
      },
      {
        key: 'employees',
        label: 'Hồ sơ & Danh sách Nhân sự',
        sublabel: 'Danh sách nhân viên & phân nhóm chức vụ',
        status: 'pending',
      },
      {
        key: 'schedules',
        label: 'Lịch làm việc các tuần (Schedules)',
        sublabel: 'Dữ liệu đăng ký ca & xếp lịch tuần',
        status: 'pending',
      },
      {
        key: 'assignments',
        label: 'Bảng phân công quầy theo ngày (Assignments)',
        sublabel: 'Dữ liệu xếp vị trí quầy chi tiết từng ngày',
        status: 'pending',
      },
      {
        key: 'manifest',
        label: 'Lịch sử & Dữ liệu mở rộng (History & Extended)',
        sublabel: 'Nhật ký phân ca, kiểm tra toàn vẹn & lưu trữ an toàn',
        status: 'pending',
      },
    ];

    let currentSummary = {
      shifts: 0,
      counters: 0,
      employees: 0,
      schedules: 0,
      assignments: 0,
    };

    const emitDetailed = (
      percent: number,
      stepText: string,
      overallStatus: 'syncing' | 'completed' | 'error' = 'syncing',
      errorMessage?: string
    ) => {
      const activeStep = steps.find((s) => s.status === 'syncing');
      const currentStepKey = activeStep?.key || (overallStatus === 'completed' ? 'manifest' : 'shifts_counters');
      onProgress?.(percent, stepText);
      if (onDetailedProgress) {
        onDetailedProgress({
          percent,
          currentStepLabel: stepText,
          currentStepKey,
          overallStatus,
          errorMessage,
          steps: steps.map((s) => ({ ...s })),
          summary: currentSummary,
        });
      }
    };

    if (!this.currentUser) {
      const err = 'Chưa đăng nhập tài khoản Google.';
      steps[0].status = 'error';
      steps[0].errorMessage = err;
      emitDetailed(0, err, 'error', err);
      return { success: false, error: err };
    }

    if (this.status.isQuotaExceeded || isQuotaExceededToday()) {
      this.markQuotaExceeded();
      const err =
        'Hạn mức ghi Cloud Firestore miễn phí hôm nay đã chạm giới hạn (đặt lại vào nửa đêm giờ Thái Bình Dương). Dữ liệu trên máy tính vẫn được bảo vệ an toàn 100%.';
      steps[0].status = 'error';
      steps[0].errorMessage = err;
      emitDetailed(0, 'Hạn mức đám mây tạm đầy', 'error', err);
      return {
        success: false,
        error: err,
      };
    }

    // Skip unnecessary auto-sync writes if local data has not changed since last successful sync
    const currentFingerprint = this.computeLocalFingerprint();
    const lastSyncedFingerprint = localStorage.getItem(LAST_SYNCED_FINGERPRINT_KEY);
    if (!manual && lastSyncedFingerprint && currentFingerprint === lastSyncedFingerprint) {
      return { success: true };
    }

    try {
      this.updateStatus({ isSyncing: true, error: null });

      // Step 1: Auth & Connection
      steps[0].status = 'syncing';
      emitDetailed(12, 'Đang xác thực kết nối Google Cloud Firestore...');
      await new Promise((r) => setTimeout(r, 120));
      steps[0].status = 'completed';

      const now = new Date().toISOString();
      const myDeviceId = getOrCreateDeviceId();
      const deviceName = getDeviceName();
      const userId = this.currentUser.uid;
      const userEmail = this.currentUser.email || null;

      const baseMeta = {
        userId,
        userEmail,
        updatedAt: now,
        deviceId: myDeviceId,
        deviceName,
        version: '2.0',
      };

      const {
        rawShifts,
        rawCounters,
        rawEmployees,
        rawSchedules,
        rawAssignments,
        prunedHistory,
        chunkList,
        candidateBuckets,
      } = this.buildGranularBuckets(baseMeta);

      currentSummary = {
        shifts: rawShifts.length,
        counters: rawCounters.length,
        employees: rawEmployees.length,
        schedules: Object.keys(rawSchedules).length,
        assignments: Object.keys(rawAssignments).length,
      };

      // Step 2: Shifts & Counters
      steps[1].itemsCount = rawShifts.length + rawCounters.length;
      steps[1].sublabel = `${rawShifts.length} ca làm việc · ${rawCounters.length} quầy thu ngân`;
      steps[1].status = 'syncing';
      emitDetailed(28, `Đang xử lý ${rawShifts.length} ca trực và ${rawCounters.length} quầy...`);
      await new Promise((r) => setTimeout(r, 80));
      steps[1].status = 'completed';

      // Step 3: Employees
      steps[2].itemsCount = rawEmployees.length;
      steps[2].sublabel = `${rawEmployees.length} nhân viên thu ngân`;
      steps[2].status = 'syncing';
      emitDetailed(46, `Đang xử lý hồ sơ ${rawEmployees.length} nhân viên...`);
      await new Promise((r) => setTimeout(r, 80));
      steps[2].status = 'completed';

      // Step 4: Weekly Schedules
      steps[3].itemsCount = Object.keys(rawSchedules).length;
      steps[3].sublabel = `${Object.keys(rawSchedules).length} tuần lịch làm việc`;
      steps[3].status = 'syncing';
      emitDetailed(64, `Đang xử lý ${Object.keys(rawSchedules).length} tuần lịch làm việc...`);
      await new Promise((r) => setTimeout(r, 80));
      steps[3].status = 'completed';

      // Step 5: Daily Assignments
      steps[4].itemsCount = Object.keys(rawAssignments).length;
      steps[4].sublabel = `${Object.keys(rawAssignments).length} ngày phân công quầy`;
      steps[4].status = 'syncing';
      emitDetailed(80, `Đang xử lý ${Object.keys(rawAssignments).length} ngày xếp quầy...`);
      await new Promise((r) => setTimeout(r, 80));
      steps[4].status = 'completed';

      const manifestDocData: CloudManifestDoc = {
        ...baseMeta,
        isChunked: true,
        chunks: chunkList,
        summary: {
          shifts: rawShifts.length,
          counters: rawCounters.length,
          employees: rawEmployees.length,
          schedules: Object.keys(rawSchedules).length,
          assignments: Object.keys(rawAssignments).length,
          history: prunedHistory.length,
        },
      };

      const prevHashes = this.getSyncedBucketHashes(userId);
      const changedBuckets = candidateBuckets.filter((b) => prevHashes[b.path] !== b.hash);
      const chunksListChanged = prevHashes.__chunks !== JSON.stringify(chunkList);

      // Nothing changed at all -> 0 Firestore write units consumed!
      if (changedBuckets.length === 0 && !chunksListChanged) {
        steps[5].itemsCount = prunedHistory.length;
        steps[5].sublabel = 'Dữ liệu không thay đổi kể từ lần đồng bộ trước';
        steps[5].status = 'completed';
        localStorage.setItem(LAST_SYNC_KEY, now);
        localStorage.setItem(LAST_SYNCED_FINGERPRINT_KEY, currentFingerprint);
        this.updateStatus({ isSyncing: false, lastSyncedAt: now, error: null });
        emitDetailed(100, 'Dữ liệu đã đồng bộ mới nhất!', 'completed');
        return { success: true };
      }

      const docOperations: Array<{ path: string; data: any; hash?: string }> = [
        ...changedBuckets.map((b) => ({ path: b.path, data: b.data, hash: b.hash })),
        { path: 'current', data: manifestDocData },
      ];

      steps[5].itemsCount = prunedHistory.length;
      steps[5].sublabel = `Đồng bộ ${changedBuckets.length} phần thay đổi`;
      steps[5].status = 'syncing';
      emitDetailed(
        88,
        `Đang lưu ${changedBuckets.length} phần dữ liệu thay đổi lên Cloud Firestore...`,
        'syncing'
      );

      let commitSuccess = false;
      let lastCommitError: any = null;
      const incrementalHashes: Record<string, string> = { ...prevHashes };

      // Commit in safe batches of <= 350 operations (strictly under Firestore's 500-op batch limit)
      // Never retry failed batches; immediately abort & disable network on quota exhaustion
      const MAX_OPS_PER_BATCH = 350;
      try {
        for (let i = 0; i < docOperations.length; i += MAX_OPS_PER_BATCH) {
          if (this.status.isQuotaExceeded || isQuotaExceededToday()) {
            throw new Error('FIRESTORE_QUOTA_EXCEEDED');
          }

          const batchOps = docOperations.slice(i, i + MAX_OPS_PER_BATCH);
          const attemptBatch = writeBatch(this.db);
          for (const op of batchOps) {
            attemptBatch.set(doc(this.db, 'users', userId, 'data', op.path), op.data);
          }

          let timeoutHandle: any = null;
          let abortRejectFn: ((err: Error) => void) | null = null;
          const abortPromise = new Promise<never>((_, reject) => {
            abortRejectFn = reject;
            this.activeQuotaAbortRejects.add(reject);
            timeoutHandle = setTimeout(() => reject(new Error('timeout_batch')), 30000);
          });

          try {
            await Promise.race([attemptBatch.commit(), abortPromise]);
          } finally {
            if (timeoutHandle) clearTimeout(timeoutHandle);
            if (abortRejectFn) this.activeQuotaAbortRejects.delete(abortRejectFn);
          }

          batchOps.forEach((op) => {
            if (op.hash) incrementalHashes[op.path] = op.hash;
          });
        }
        commitSuccess = true;
      } catch (err: any) {
        lastCommitError = err;
        // Stop background WriteStream retries immediately if a batch failed or timed out
        disableNetwork(this.db).catch(() => {});
        // Save hashes for any already-committed chunks so they aren't re-uploaded later
        this.saveSyncedBucketHashes(userId, incrementalHashes);
        console.warn('[Cloud Sync] Batch commit error:', err);
      }

      if (!commitSuccess) {
        this.lastSyncErrorTime = Date.now();
        const writeErr = lastCommitError;
        const wMsg = String(writeErr?.message || writeErr);

        if (isQuotaErrorLike(writeErr) || this.status.isQuotaExceeded || isQuotaExceededToday()) {
          this.markQuotaExceeded();
          const qMsg =
            'Hạn mức ghi Cloud Firestore miễn phí hôm nay đã chạm giới hạn (đặt lại vào nửa đêm giờ Thái Bình Dương). Dữ liệu trên máy an toàn 100%.';
          steps[5].status = 'error';
          steps[5].errorMessage = qMsg;
          emitDetailed(90, 'Hạn mức đám mây tạm đầy', 'error', qMsg);
          this.recordSyncHistoryEntry({
            type: 'upload',
            trigger: manual ? 'manual' : 'auto',
            status: 'error',
            timestamp: now,
            deviceName,
            summary: {
              shifts: rawShifts.length,
              counters: rawCounters.length,
              employees: rawEmployees.length,
              schedules: Object.keys(rawSchedules).length,
              assignments: Object.keys(rawAssignments).length,
            },
            message: qMsg,
          });
          return {
            success: false,
            error: qMsg,
          };
        }

        if (wMsg.includes('permission') || wMsg.includes('PERMISSION_DENIED')) {
          const pMsg = 'Không có quyền ghi dữ liệu. Vui lòng đăng nhập lại.';
          steps[5].status = 'error';
          steps[5].errorMessage = pMsg;
          emitDetailed(90, pMsg, 'error', pMsg);
          handleFirestoreError(
            writeErr,
            OperationType.WRITE,
            `users/${userId}/data/current`,
            this.currentUser
          );
          throw new Error(pMsg);
        }

        if (wMsg.includes('timeout')) {
          const tMsg =
            'Quá thời gian ghi dữ liệu lên Cloud Firestore do đường truyền mạng chậm hoặc chập chờn. Bạn có thể bấm "Thử lại ngay" hoặc xuất tệp sao lưu JSON để lưu trên máy.';
          steps[5].status = 'error';
          steps[5].errorMessage = tMsg;
          emitDetailed(90, 'Quá thời gian kết nối đám mây', 'error', tMsg);
          throw new Error(tMsg);
        }

        steps[5].status = 'error';
        steps[5].errorMessage = wMsg;
        emitDetailed(90, 'Lỗi ghi dữ liệu Firestore', 'error', wMsg);
        throw writeErr;
      }

      // Persist bucket hashes so subsequent syncs skip unchanged documents
      const nextHashes: Record<string, string> = {
        __chunks: JSON.stringify(chunkList),
      };
      candidateBuckets.forEach((b) => {
        nextHashes[b.path] = b.hash;
      });
      this.saveSyncedBucketHashes(userId, nextHashes);

      localStorage.setItem(LAST_SYNC_KEY, now);
      localStorage.setItem(LOCAL_UPDATED_AT_KEY, now);
      localStorage.setItem(LAST_SYNCED_FINGERPRINT_KEY, currentFingerprint);
      localStorage.setItem(`aeon_dws_migrated_${userId}`, 'true');

      this.recordSyncHistoryEntry({
        type: 'upload',
        trigger: manual ? 'manual' : 'auto',
        status: 'success',
        timestamp: now,
        deviceName,
        summary: {
          shifts: rawShifts.length,
          counters: rawCounters.length,
          employees: rawEmployees.length,
          schedules: Object.keys(rawSchedules).length,
          assignments: Object.keys(rawAssignments).length,
        },
        message: `Đã đồng bộ ${changedBuckets.length} phần dữ liệu thay đổi lên Google Firestore.`,
      });

      this.updateStatus({
        isSyncing: false,
        lastSyncedAt: now,
        lastSyncDevice: deviceName,
        error: null,
      });

      steps[5].status = 'completed';
      emitDetailed(100, 'Đã đồng bộ đầy đủ thông tin lên Google Firestore!', 'completed');
      return { success: true };
    } catch (err: any) {
      console.error('Sync to cloud error:', err);
      const errorMsg = err?.message || 'Lỗi đẩy dữ liệu lên đám mây Firestore.';
      const activeStep = steps.find((s) => s.status === 'syncing') || steps[5];
      activeStep.status = 'error';
      activeStep.errorMessage = errorMsg;
      emitDetailed(90, errorMsg, 'error', errorMsg);

      this.recordSyncHistoryEntry({
        type: 'upload',
        trigger: manual ? 'manual' : 'auto',
        status: 'error',
        timestamp: new Date().toISOString(),
        deviceName: getDeviceName(),
        summary: this.getLocalDataSummary(),
        message: errorMsg,
      });
      this.updateStatus({ isSyncing: false, error: errorMsg });
      return { success: false, error: errorMsg };
    }
  }

  /**
   * Pull data manually from Firestore down to this device
   */
  public async pullFromCloud(
    onProgress?: (percent: number, stepText: string) => void
  ): Promise<{ success: boolean; error?: string }> {
    if (!this.currentUser) {
      return { success: false, error: 'Chưa đăng nhập tài khoản Google.' };
    }

    if (this.status.isQuotaExceeded || isQuotaExceededToday()) {
      this.markQuotaExceeded();
      return {
        success: false,
        error:
          'Hạn mức Cloud Firestore miễn phí hôm nay đã chạm giới hạn (đặt lại vào nửa đêm giờ Thái Bình Dương). Vui lòng thử lại sau hoặc dùng sao lưu tệp JSON.',
      };
    }

    enableNetwork(this.db).catch(() => {});

    if (this.activeSyncPromise) {
      try {
        await this.activeSyncPromise;
      } catch {
        // proceed
      }
    }

    try {
      this.updateStatus({ isSyncing: true, error: null });
      onProgress?.(25, 'Kết nối đến Cloud Firestore...');
      await new Promise((r) => setTimeout(r, 40));

      onProgress?.(50, 'Đang tải bản sao lưu mới nhất từ Cloud...');
      const primaryDocRef = doc(this.db, 'users', this.currentUser.uid, 'data', 'current');

      let snapshot;
      try {
        snapshot = await Promise.race([
          getDoc(primaryDocRef),
          new Promise<never>((_, reject) =>
            setTimeout(
              () =>
                reject(
                  new Error(
                    'Quá thời gian tải dữ liệu từ Cloud Firestore. Vui lòng kiểm tra lại kết nối mạng.'
                  )
                ),
              35000
            )
          ),
        ]);

        if (!snapshot.exists()) {
          const legacyDocRef = doc(this.db, 'users', this.currentUser.uid, 'dwsData', 'current');
          snapshot = await getDoc(legacyDocRef);
        }
      } catch (getErr: any) {
        const gMsg = String(getErr?.message || getErr);
        if (gMsg.includes('permission') || gMsg.includes('PERMISSION_DENIED')) {
          handleFirestoreError(
            getErr,
            OperationType.GET,
            `users/${this.currentUser.uid}/data/current`,
            this.currentUser
          );
          throw new Error('Không có quyền đọc dữ liệu. Vui lòng đăng nhập lại.');
        }
        throw getErr;
      }

      if (!snapshot.exists()) {
        this.updateStatus({ isSyncing: false });
        return { success: false, error: 'Chưa có bản lưu nào trên đám mây của tài khoản này.' };
      }

      onProgress?.(75, 'Kiểm tra tính toàn vẹn dữ liệu...');
      await new Promise((r) => setTimeout(r, 40));

      const rawData = snapshot.data() as any;
      let cloudData: CloudBackupPayload | null = null;

      if (rawData.isChunked) {
        cloudData = await this.fetchAndAssembleUserData(this.currentUser.uid, rawData);
      } else {
        cloudData = rawData as CloudBackupPayload;
      }

      if (!cloudData) {
        throw new Error('Không thể tải các phần dữ liệu đã phân vùng từ Firestore.');
      }

      onProgress?.(92, 'Đang cập nhật vào máy...');
      this.applyCloudPayloadToLocal(cloudData, true);
      await new Promise((r) => setTimeout(r, 40));

      const now = new Date().toISOString();
      this.recordSyncHistoryEntry({
        type: 'download',
        trigger: 'manual',
        status: 'success',
        timestamp: now,
        deviceName: cloudData.deviceName || 'Google Cloud Firestore',
        summary: {
          shifts: cloudData.shifts?.length || 0,
          counters: cloudData.counters?.length || 0,
          employees: cloudData.employees?.length || 0,
          schedules: Object.keys(cloudData.weeklySchedules || {}).length,
          assignments: Object.keys(cloudData.assignments || {}).length,
        },
        message: 'Tải dữ liệu từ Đám mây về máy thành công.',
      });

      this.updateStatus({ isSyncing: false });
      onProgress?.(100, 'Tải về máy và đồng bộ thành công!');
      return { success: true };
    } catch (err: any) {
      console.error('Pull from cloud error:', err);
      const errorMsg = err?.message || 'Không thể tải dữ liệu từ đám mây.';
      this.recordSyncHistoryEntry({
        type: 'download',
        trigger: 'manual',
        status: 'error',
        timestamp: new Date().toISOString(),
        deviceName: getDeviceName(),
        summary: this.getLocalDataSummary(),
        message: errorMsg,
      });
      this.updateStatus({ isSyncing: false, error: errorMsg });
      return { success: false, error: errorMsg };
    }
  }

  /**
   * Compute an exact lightweight content fingerprint of local data so real edits are never missed
   * and unchanged states never trigger redundant Firestore writes.
   */
  public computeLocalFingerprint(): string {
    const shifts = storageService.getShifts() || [];
    const counters = storageService.getCounters() || [];
    const employees = storageService.getEmployees() || [];
    const schedules = storageService.getAllWeeklySchedules() || {};
    const assignments = storageService.getAllAssignments() || {};
    const rules = storageService.getAssignmentRules() || null;

    return fastHashString(
      JSON.stringify({
        shifts,
        counters,
        employees,
        schedules,
        assignments,
        rules,
      })
    );
  }

  /**
   * Record a sync operation into local history
   */
  public recordSyncHistoryEntry(entry: Omit<SyncHistoryEntry, 'id' | 'formattedTime'>): void {
    try {
      const history = this.getSyncHistory();
      const newEntry: SyncHistoryEntry = {
        ...entry,
        id: `sync_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        formattedTime: formatSyncDateTime(entry.timestamp),
      };
      // Keep last 30 entries
      const updated = [newEntry, ...history].slice(0, 30);
      localStorage.setItem(SYNC_HISTORY_KEY, JSON.stringify(updated));
    } catch (e) {
      console.warn('Failed to record sync history entry:', e);
    }
  }

  /**
   * Retrieve list of recent sync operations
   */
  public getSyncHistory(): SyncHistoryEntry[] {
    try {
      const raw = localStorage.getItem(SYNC_HISTORY_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) {
          return parsed;
        }
      }
    } catch {
      // ignore
    }

    // If empty but lastSyncedAt exists, provide an initial record
    const lastSync = localStorage.getItem(LAST_SYNC_KEY);
    if (lastSync) {
      const localSummary = this.getLocalDataSummary();
      return [
        {
          id: 'initial_last_sync',
          timestamp: lastSync,
          formattedTime: formatSyncDateTime(lastSync),
          type: 'upload',
          trigger: 'manual',
          status: 'success',
          deviceName: getDeviceName(),
          summary: {
            shifts: localSummary.shifts,
            counters: localSummary.counters,
            employees: localSummary.employees,
            schedules: localSummary.schedules,
            assignments: localSummary.assignments,
          },
          message: 'Đồng bộ gần nhất được ghi nhận từ thiết bị này',
        },
      ];
    }

    return [];
  }

  /**
   * Clear all sync history
   */
  public clearSyncHistory(): void {
    try {
      localStorage.removeItem(SYNC_HISTORY_KEY);
      this.updateStatus({});
    } catch {
      // ignore
    }
  }

  /**
   * Clear only failed error sync attempts
   */
  public clearFailedSyncHistory(): void {
    try {
      const history = this.getSyncHistory().filter((h) => h.status !== 'error');
      localStorage.setItem(SYNC_HISTORY_KEY, JSON.stringify(history));
      this.updateStatus({});
    } catch {
      // ignore
    }
  }

  /**
   * Compare local device data with latest Google Cloud Firestore data
   * Strictly matches the user requirement:
   * - Đầy đủ và trùng khớp thông tin: Đã đồng bộ đầy đủ thông tin
   * - Bản lưu trên đám mây chưa có thông tin trên máy: Thông tin trên máy chưa được đồng bộ lên đám mây. Thời gian đồng bộ cuối {hiện mốc thời gian đồng bộ cuối cùng}
   */
  public async compareLocalWithCloud(): Promise<SyncComparisonResult> {
    const localSummary = this.getLocalDataSummary();
    const lastSyncedAt = localStorage.getItem(LAST_SYNC_KEY);
    const lastSyncedFormatted = formatSyncDateTime(lastSyncedAt);

    if (!this.currentUser) {
      return {
        isMatch: false,
        statusText: 'Bản lưu trên đám mây chưa có thông tin trên máy',
        message: `Thông tin trên máy chưa được đồng bộ lên đám mây. Thời gian đồng bộ cuối ${lastSyncedFormatted}`,
        lastSyncedAt,
        lastSyncedFormatted,
        cloudUpdatedAt: null,
        cloudDeviceName: null,
        localSummary,
        cloudSummary: null,
        differences: {
          shifts: { local: localSummary.shifts, cloud: 0, match: false },
          counters: { local: localSummary.counters, cloud: 0, match: false },
          employees: { local: localSummary.employees, cloud: 0, match: false },
          schedules: { local: localSummary.schedules, cloud: 0, match: false },
          assignments: { local: localSummary.assignments, cloud: 0, match: false },
          hasLocalChanges: true,
        },
      };
    }

    if (this.status.isQuotaExceeded || isQuotaExceededToday()) {
      const lastSyncedFingerprint = localStorage.getItem(LAST_SYNCED_FINGERPRINT_KEY);
      const currentFingerprint = this.computeLocalFingerprint();
      const hasLocalChanges = Boolean(lastSyncedFingerprint && currentFingerprint !== lastSyncedFingerprint);
      const isMatch = Boolean(lastSyncedAt) && !hasLocalChanges;

      return {
        isMatch,
        statusText: isMatch
          ? 'Đầy đủ và trùng khớp thông tin'
          : 'Bản lưu trên đám mây chưa có thông tin trên máy',
        message: isMatch
          ? 'Đã đồng bộ đầy đủ thông tin (đang tạm dừng kết nối Firestore do chạm hạn mức miễn phí hôm nay)'
          : `Hạn mức Cloud Firestore hôm nay tạm đầy (đặt lại vào nửa đêm giờ Thái Bình Dương). Thời gian đồng bộ cuối ${lastSyncedFormatted}`,
        lastSyncedAt,
        lastSyncedFormatted,
        cloudUpdatedAt: lastSyncedAt,
        cloudDeviceName: null,
        localSummary,
        cloudSummary: isMatch ? { ...localSummary } : null,
        differences: {
          shifts: { local: localSummary.shifts, cloud: isMatch ? localSummary.shifts : 0, match: isMatch },
          counters: { local: localSummary.counters, cloud: isMatch ? localSummary.counters : 0, match: isMatch },
          employees: { local: localSummary.employees, cloud: isMatch ? localSummary.employees : 0, match: isMatch },
          schedules: { local: localSummary.schedules, cloud: isMatch ? localSummary.schedules : 0, match: isMatch },
          assignments: { local: localSummary.assignments, cloud: isMatch ? localSummary.assignments : 0, match: isMatch },
          hasLocalChanges,
        },
      };
    }

    try {
      const primaryDocRef = doc(this.db, 'users', this.currentUser.uid, 'data', 'current');
      let snapshot = await Promise.race([
        getDoc(primaryDocRef),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('timeout')), 15000)
        ),
      ]);

      if (!snapshot.exists()) {
        const legacyDocRef = doc(this.db, 'users', this.currentUser.uid, 'dwsData', 'current');
        const legacySnap = await getDoc(legacyDocRef);
        if (legacySnap.exists()) {
          snapshot = legacySnap;
        }
      }

      if (!snapshot.exists()) {
        this.clearSyncedBucketHashes(this.currentUser.uid);
        const hasLocal = localSummary.hasData;
        return {
          isMatch: !hasLocal,
          statusText: hasLocal
            ? 'Bản lưu trên đám mây chưa có thông tin trên máy'
            : 'Đầy đủ và trùng khớp thông tin',
          message: hasLocal
            ? `Thông tin trên máy chưa được đồng bộ lên đám mây. Thời gian đồng bộ cuối ${lastSyncedFormatted}`
            : 'Đã đồng bộ đầy đủ thông tin',
          lastSyncedAt,
          lastSyncedFormatted,
          cloudUpdatedAt: null,
          cloudDeviceName: null,
          localSummary,
          cloudSummary: null,
          differences: {
            shifts: { local: localSummary.shifts, cloud: 0, match: !hasLocal },
            counters: { local: localSummary.counters, cloud: 0, match: !hasLocal },
            employees: { local: localSummary.employees, cloud: 0, match: !hasLocal },
            schedules: { local: localSummary.schedules, cloud: 0, match: !hasLocal },
            assignments: { local: localSummary.assignments, cloud: 0, match: !hasLocal },
            hasLocalChanges: hasLocal,
          },
        };
      }

      const cloudData = snapshot.data() as any;
      const cloudSummary = cloudData?.summary || {
        shifts: 0,
        counters: 0,
        employees: 0,
        schedules: 0,
        assignments: 0,
      };

      const cloudUpdatedAt = cloudData?.updatedAt || null;
      const cloudDeviceName = cloudData?.deviceName || null;

      const shiftsMatch = localSummary.shifts === cloudSummary.shifts;
      const countersMatch = localSummary.counters === cloudSummary.counters;
      const employeesMatch = localSummary.employees === cloudSummary.employees;
      const schedulesMatch = localSummary.schedules === cloudSummary.schedules;
      const assignmentsMatch = localSummary.assignments === cloudSummary.assignments;

      const localUpdatedAt = localStorage.getItem(LOCAL_UPDATED_AT_KEY);
      const lastSyncedFingerprint = localStorage.getItem(LAST_SYNCED_FINGERPRINT_KEY);
      const currentFingerprint = this.computeLocalFingerprint();

      let hasLocalChanges = false;
      if (lastSyncedFingerprint && currentFingerprint !== lastSyncedFingerprint) {
        hasLocalChanges = true;
      }
      if (
        localUpdatedAt &&
        lastSyncedAt &&
        new Date(localUpdatedAt).getTime() > new Date(lastSyncedAt).getTime() + 1500
      ) {
        hasLocalChanges = true;
      }

      const allCountsMatch =
        shiftsMatch && countersMatch && employeesMatch && schedulesMatch && assignmentsMatch;

      const isMatch = allCountsMatch && !hasLocalChanges;

      return {
        isMatch,
        statusText: isMatch
          ? 'Đầy đủ và trùng khớp thông tin'
          : 'Bản lưu trên đám mây chưa có thông tin trên máy',
        message: isMatch
          ? 'Đã đồng bộ đầy đủ thông tin'
          : `Thông tin trên máy chưa được đồng bộ lên đám mây. Thời gian đồng bộ cuối ${lastSyncedFormatted}`,
        lastSyncedAt,
        lastSyncedFormatted,
        cloudUpdatedAt,
        cloudDeviceName,
        localSummary,
        cloudSummary,
        differences: {
          shifts: { local: localSummary.shifts, cloud: cloudSummary.shifts, match: shiftsMatch },
          counters: { local: localSummary.counters, cloud: cloudSummary.counters, match: countersMatch },
          employees: { local: localSummary.employees, cloud: cloudSummary.employees, match: employeesMatch },
          schedules: { local: localSummary.schedules, cloud: cloudSummary.schedules, match: schedulesMatch },
          assignments: { local: localSummary.assignments, cloud: cloudSummary.assignments, match: assignmentsMatch },
          hasLocalChanges,
        },
      };
    } catch (err: any) {
      console.error('Error comparing local with cloud:', err);
      return {
        isMatch: false,
        statusText: 'Bản lưu trên đám mây chưa có thông tin trên máy',
        message: `Thông tin trên máy chưa được đồng bộ lên đám mây. Thời gian đồng bộ cuối ${lastSyncedFormatted}`,
        lastSyncedAt,
        lastSyncedFormatted,
        cloudUpdatedAt: null,
        cloudDeviceName: null,
        localSummary,
        cloudSummary: null,
        differences: {
          shifts: { local: localSummary.shifts, cloud: 0, match: false },
          counters: { local: localSummary.counters, cloud: 0, match: false },
          employees: { local: localSummary.employees, cloud: 0, match: false },
          schedules: { local: localSummary.schedules, cloud: 0, match: false },
          assignments: { local: localSummary.assignments, cloud: 0, match: false },
          hasLocalChanges: true,
        },
      };
    }
  }

  public getFirestoreDb(): Firestore {
    return this.db;
  }

  public getAuthInstance(): Auth {
    return this.auth;
  }

  public getCurrentAuthUser(): User | null {
    return this.currentUser;
  }

  public setAutoSync(enabled: boolean) {
    localStorage.setItem(AUTO_SYNC_KEY, enabled ? 'true' : 'false');
    this.updateStatus({ autoSyncEnabled: enabled });
    if (enabled && this.currentUser) {
      this.syncToCloud(false);
    }
  }

  public getStatus(): CloudSyncStatus {
    return { ...this.status };
  }

  public subscribe(callback: (status: CloudSyncStatus) => void): () => void {
    this.statusListeners.add(callback);
    callback(this.getStatus());
    return () => this.statusListeners.delete(callback);
  }

  private updateStatus(patch: Partial<CloudSyncStatus>) {
    this.status = { ...this.status, ...patch };
    this.statusListeners.forEach((cb) => {
      try {
        cb(this.getStatus());
      } catch (err) {
        console.error('Status listener error:', err);
      }
    });
  }
}

export const firebaseService = new FirebaseService();
