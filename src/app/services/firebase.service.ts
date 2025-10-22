// src/app/services/firebase.service.ts
import { Injectable, inject, runInInjectionContext, Injector } from '@angular/core';
import { Auth, signInWithEmailAndPassword, createUserWithEmailAndPassword, signOut, User, PhoneAuthProvider, linkWithCredential, RecaptchaVerifier, updateProfile } from '@angular/fire/auth';
import { Firestore, doc, setDoc, getDoc, addDoc, collection, query, where, orderBy, limit, getDocs, updateDoc, deleteDoc, writeBatch, deleteField } from '@angular/fire/firestore';
import { onSnapshot, Unsubscribe } from '@firebase/firestore';
import { Storage, ref, uploadBytes, getDownloadURL, deleteObject } from '@angular/fire/storage';
import { CloudinaryService } from './cloudinary.service';

// Database structure interfaces
interface UserData {
  email: string;
  createdAt: string;
  name?: string;
  photo?: string;
  lastLoginAt?: string;
  role?: 'patient' | 'caregiver' | 'standard';
  securityCode?: string;
  caregiverPassword?: string;
  caregiverPasswordSetAt?: number;
  patientInfo?: {
    name: string;
    age?: number;
    gender?: string;
    condition?: string;
    dateOfBirth?: string;
    medicalId?: string;
    notes?: string;
  };
  caregiverInfo?: {
    name: string;
    relationship?: string;
    contactEmail?: string;
    contactPhone?: string;
    notes?: string;
  };
}

interface CategoryMatchSession {
  id: string;
  timestamp: string;
  correct: number;
  total: number;
  accuracy: number;
}

interface UserProgress {
  overallStats: {
    accuracy: number;
    avgTimePerCard: number;
    totalCards: number;
    skippedCards: number;
  };
  categoryStats: {
    name: string;
    icon: string;
    accuracy: number;
    cardsPlayed: number;
    avgTime: number;
  }[];
  categoryMatch: {
    sessions: { [sessionId: string]: CategoryMatchSession };
    totalSessions: number;
    overallAccuracy: number;
  };
  lastCalculated: string;
  // New comprehensive stats fields
  accuracyOverTime?: {
    today: number;
    week: number;
    month: number;
    allTime: number;
  };
  recentSessions?: any[];
  totalSessions?: number;
}

interface GameSession {
  category: string;
  correctAnswers: number;
  totalQuestions: number;
  totalTime: number;
  skipped: number;
  timestamp: string;
}

interface UserCategory {
  id: string;
  name: string;
  description?: string;
  emoji?: string;
  createdAt: number;
  userId: string;
}

interface UserCard {
  id: string;
  categoryId: string;
  userId: string;
  type: 'photo' | 'video' | 'manual';
  src: string;
  label?: string;
  audio?: string | null;
  duration?: number;
  createdAt: number;
}

interface TrustedContact {
  id: string;
  patientUserId: string;
  caregiverUserId: string;
  patientName?: string;
  caregiverName?: string;
  patientEmail?: string;
  caregiverEmail?: string;
  createdAt: string;
  createdBy: string;
}

@Injectable({
  providedIn: 'root'
})
export class FirebaseService {
  private auth = inject(Auth);
  private firestore = inject(Firestore);
  private storage = inject(Storage);
  private injector = inject(Injector);
  private cloudinaryService = inject(CloudinaryService);

  constructor() {
    console.log('Firebase service initialized successfully');
  }

  async login(email: string, password: string): Promise<User> {
    const userCredential = await signInWithEmailAndPassword(this.auth, email, password);
    return userCredential.user;
  }

  async signup(
    email: string,
    password: string,
    name?: string,
    phoneNumber?: string,
    patientInfo?: {
      name: string;
      age?: number;
      gender?: string;
      condition?: string;
      dateOfBirth?: string;
      medicalId?: string;
      notes?: string;
    },
    caregiverInfo?: {
      name: string;
      relationship?: string;
      contactEmail?: string;
      contactPhone?: string;
      notes?: string;
    }
  ): Promise<User> {
    // Validate required fields
    if (!email || typeof email !== 'string') {
      throw new Error('Valid email is required');
    }
    if (!password || typeof password !== 'string') {
      throw new Error('Valid password is required');
    }
    if (!name || typeof name !== 'string') {
      throw new Error('Valid name is required');
    }
    if (!phoneNumber || typeof phoneNumber !== 'string') {
      throw new Error('Valid phone number is required');
    }

    // Validate email format
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email.trim())) {
      throw new Error('Invalid email format');
    }

    // Validate phone number (at least 10 digits)
    const phoneDigitsOnly = phoneNumber.replace(/\D/g, '');
    if (phoneDigitsOnly.length < 10) {
      throw new Error('Phone number must have at least 10 digits');
    }

    // Validate name is not just whitespace
    if (name.trim().length === 0) {
      throw new Error('Name cannot be empty');
    }

    let userCredential;
    try {
      userCredential = await createUserWithEmailAndPassword(this.auth, email, password);
    } catch (error: any) {
      // If auth creation fails, throw immediately
      throw error;
    }

    const uid = userCredential.user.uid;

    try {
      // Generate a unique security code for this account
      const securityCode = await this.generateUniqueSecurityCode();

      // Create user document with profile data (no default data for games/videos/flashcards)
      const userData: UserData = {
        email: email.trim(),
        createdAt: new Date().toISOString(),
        name: name.trim(),
        role: 'standard',
        securityCode,
        // Store provided profiles; avoid undefined writes
        patientInfo: patientInfo ? this.sanitizeForFirestore(patientInfo) as any : undefined,
        caregiverInfo: caregiverInfo ? this.sanitizeForFirestore(caregiverInfo) as any : undefined
      };

      await setDoc(doc(this.firestore, 'users', uid), this.sanitizeForFirestore({ ...userData, phoneNumber: phoneNumber.trim() }));

      // Create security code entry for public access
      await this.createSecurityCodeEntry(uid, securityCode, { email: email.trim(), name: name.trim() });

      // Optionally set displayName on Auth profile
      try { await updateProfile(userCredential.user, { displayName: name.trim() }); } catch {}

      // Initialize zeroed progress document so Progress Page shows 0s by default
      await this.initializeUserProgress(uid);

      return userCredential.user;
    } catch (firestoreError: any) {
      // If Firestore write fails, delete the Auth user to maintain consistency
      console.error('Firestore write failed during signup, rolling back Auth user:', firestoreError);
      try {
        await userCredential.user.delete();
        console.log('Auth user deleted due to Firestore failure');
      } catch (deleteError) {
        console.error('Failed to delete Auth user after Firestore error:', deleteError);
      }
      // Re-throw the original Firestore error
      throw firestoreError;
    }
  }

  /** Begin phone OTP (requires platform-specific reCAPTCHA in web). Returns verificationId. */
  async startPhoneOTP(phoneNumber: string, containerId = 'recaptcha-container'): Promise<string> {
    const auth = this.auth as any;
    const mod = await import('@angular/fire/auth');
    // Create or reuse invisible reCAPTCHA
    const verifier = new mod.RecaptchaVerifier(auth, containerId, { size: 'invisible' }) as RecaptchaVerifier;
    const confirmation = await mod.signInWithPhoneNumber(auth, phoneNumber, verifier as any);
    return confirmation.verificationId;
  }

  /** Verify phone OTP and link to current user */
  async verifyPhoneOTP(verificationId: string, code: string): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');
    const cred = PhoneAuthProvider.credential(verificationId, code);
    await linkWithCredential(user, cred as any);
    // Persist phone on profile doc
    try {
      const phoneNumber = (user.phoneNumber || null) as any;
      await updateDoc(doc(this.firestore, 'users', user.uid), this.sanitizeForFirestore({ phoneNumber }));
    } catch {}
  }

  /** Save or update patient details under users/{uid}/patientInfo subcollection */
  async savePatientDetails(details: { name: string; age?: number; sex?: string; relationship?: string; notes?: string; emergencyContact?: string }): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    // Save to patientInfo subcollection under the user document
    const patientDetailsRef = doc(this.firestore, 'users', user.uid, 'patientInfo', user.uid);
    await setDoc(patientDetailsRef, {
      name: details.name,
      age: details.age || null,
      sex: details.sex || null,
      relationship: details.relationship || null,
      notes: details.notes || null,
      emergencyContact: details.emergencyContact || null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }, { merge: true });
  }

  /** Save or update additional user details */
  async saveAdditionalUserDetails(details: { fullName?: string; phoneNumber?: string; address?: string; secondaryEmail?: string; notes?: string; preferredLanguage?: string }): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');
    await setDoc(doc(this.firestore, 'users', user.uid), this.sanitizeForFirestore({ additional: details, phoneNumber: details.phoneNumber || undefined }), { merge: true });
  }

  /**
   * Create a flashcard under users/{uid}/userFlashcards/{category}/cards/{cardId} and auto-create activity entries.
   * Supports built-in categories (people/places/objects) and custom categories via categoryId.
   * Only allowed for caregivers/standard (not patient mode).
   */
  async createFlashcard(
    card: Omit<UserCard, 'id' | 'userId' | 'createdAt'> &
      { type: 'photo' | 'video' | 'manual'; category?: 'people' | 'places' | 'objects' | 'custom-category' | 'photo-memories'; categoryId?: string }
  ): Promise<string> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    // role check (patient cannot create)
    const profile = await this.getUserProfile(user.uid);
    if (profile?.role === 'patient') {
      throw new Error('Patients cannot create content');
    }

    const cardId = `card_${Date.now()}_${Math.random().toString(36).slice(2,8)}`;
    const data: any = this.sanitizeForFirestore({
      id: cardId,
      userId: user.uid,
      createdAt: Date.now(),
      ...card
    });

    // Determine structured path under userFlashcards
    const builtinCategory = (card as any).category as string | undefined;
    const customCategoryId = (card as any).categoryId as string | undefined;

    if (builtinCategory && ['people','places','objects','custom-category','photo-memories'].includes(builtinCategory)) {
      await setDoc(doc(this.firestore, 'users', user.uid, 'userFlashcards', builtinCategory, 'cards', cardId), data);
    } else if (customCategoryId) {
      // Store custom-category cards under userFlashcards/custom-category/cards/{id} with categoryId inside the doc
      await setDoc(doc(this.firestore, 'users', user.uid, 'userFlashcards', 'custom-category', 'cards', cardId), this.sanitizeForFirestore({ ...data, categoryId: customCategoryId }));
    } else {
      // Fallback: default to photo-memories bucket if no category provided
      await setDoc(doc(this.firestore, 'users', user.uid, 'userFlashcards', 'photo-memories', 'cards', cardId), data);
    }

    // Auto-create activity entries for games referencing this card
    const activities = [
      { id: `nameThatMemory_${cardId}`, type: 'nameThatMemory', cardId },
      { id: `categoryMatch_${cardId}`, type: 'categoryMatch', cardId }
    ];

    for (const a of activities) {
      const activityDoc = doc(this.firestore, 'users', user.uid, 'activities', a.id);
      await setDoc(activityDoc, this.sanitizeForFirestore({
        id: a.id,
        type: a.type,
        cardId: a.cardId,
        createdAt: Date.now()
      }));
    }

    // Cache locally for offline support
    try {
      const cachedKey = `cachedGameFlashcards_${user.uid}`;
      const cached = JSON.parse(localStorage.getItem(cachedKey) || '[]');
      const newCard = {
        id: cardId,
        label: card.label,
        image: card.src || (card as any).image,
        category: builtinCategory || (customCategoryId ? 'custom-category' : 'photo-memories'),
        createdAt: Date.now()
      };
      cached.unshift(newCard);
      localStorage.setItem(cachedKey, JSON.stringify(cached));
    } catch (e) {
      console.warn('Failed to cache flashcard locally:', e);
    }

    return cardId;
  }

  /**
   * Realtime subscription to all user's flashcards aggregated from structured userFlashcards/<bucket>/cards.
   * Maintains backwards compatibility with views expecting a flat list.
   */
  subscribeToFlashcards(onChange: (cards: any[]) => void): Unsubscribe {
    const uid = this.getCurrentUser()?.uid || localStorage.getItem('userId') || '';
    if (!uid) throw new Error('User not authenticated');
    const categories = ['people','places','objects','custom-category','photo-memories'];
    const unsubs: Unsubscribe[] = [];
    const latest: Record<string, any[]> = {};
    const emit = () => {
      const merged = Object.values(latest).flat();
      // Map to flat structure similar to legacy
      const mapped = merged.map((d: any) => ({
        id: d.id,
        label: d.label,
        src: d.src || d.image,
        image: d.image || d.src,
        audio: d.audio,
        category: (d.category || d._bucket || '').toString(),
        createdAt: d.createdAt || Date.now(),
      }));
      // de-dup by label+image
      const seen = new Set<string>();
      const unique = mapped.filter(c => { const k = `${(c.label||'').toLowerCase()}::${c.src||''}`; if (seen.has(k)) return false; seen.add(k); return true; });
      unique.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      onChange(unique);
    };
    for (const cat of categories) {
      const qy = query(collection(this.firestore, 'users', uid, 'userFlashcards', cat, 'cards'), orderBy('createdAt', 'desc'));
      const u = onSnapshot(qy, (snap) => {
        latest[cat] = snap.docs.map(d => ({ _bucket: cat, ...(d.data() as any) }));
        emit();
      });
      unsubs.push(u);
    }
    return () => { unsubs.forEach(u => { try { u(); } catch {} }); };
  }

  /** Subscribe to structured game flashcards across People/Places/Objects (from userFlashcards only) */
  subscribeToGameFlashcards(onChange: (cards: Array<{ id: string; label: string; image: string; category: string; audio?: string; duration?: number; createdAt?: number }>) => void): Unsubscribe {
    let uid = this.getCurrentUser()?.uid || localStorage.getItem('userId') || '';
    if (!uid) { console.warn('subscribeToGameFlashcards: no UID available yet; will no-op.'); return () => {}; }
    const cats: Array<'people' | 'places' | 'objects'> = ['people','places','objects'];
    const unsubs: Unsubscribe[] = [];
    const latest: Record<string, any[]> = {};
    const emit = () => {
      const merged = Object.values(latest).flat().map((d: any) => ({ id: d.id, label: d.label, image: d.src || d.image, audio: d.audio || undefined, duration: d.duration || 0, category: (d.category || '').toString(), createdAt: d.createdAt }))
        .filter((c: any) => !!c.label && !!c.image);
      const seen = new Set<string>();
      const unique = merged.filter((c: any) => { const k = `${c.category}::${c.label.toLowerCase()}::${c.image}`; if (seen.has(k)) return false; seen.add(k); return true; });
      unique.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
      try { localStorage.setItem('cachedGameFlashcards', JSON.stringify(unique)); } catch {}
      onChange(unique as any);
    };
    for (const cat of cats) {
      const qStructured = query(collection(this.firestore, 'users', uid, 'userFlashcards', cat, 'cards'), orderBy('createdAt', 'desc'));
      const u1 = onSnapshot(qStructured, (snap) => {
        latest[cat] = snap.docs.map(d => d.data());
        emit();
      }, (err) => { console.warn('structured snapshot error', err); });
      unsubs.push(u1);
    }
    return () => { unsubs.forEach(u => { try { u(); } catch {} }); };
  }

  /** One-time fetch of game flashcards from structured paths */
  async getGameFlashcardsOnce(): Promise<Array<{ id: string; label: string; image: string; category: string; audio?: string; duration?: number; createdAt?: number }>> {
    const uid = this.getCurrentUser()?.uid || localStorage.getItem('userId') || '';
    if (!uid) return [];
    const out: any[] = [];
    const cats: Array<'people' | 'places' | 'objects'> = ['people','places','objects'];
    for (const cat of cats) {
      try {
        const structured = await getDocs(query(collection(this.firestore, 'users', uid, 'userFlashcards', cat, 'cards'), orderBy('createdAt', 'desc')));
        structured.docs.forEach(d => out.push({ ...(d.data() as any), category: cat }));
      } catch (e) {
        console.warn('getGameFlashcardsOnce structured read error for', cat, e);
      }
    }
    const mapped = out
      .map((d: any) => ({ id: d.id, label: d.label, image: d.src || d.image, audio: d.audio || undefined, duration: d.duration || 0, category: (d.category || '').toString(), createdAt: d.createdAt }))
      .filter((c: any) => !!c.label && !!c.image);
    const seen = new Set<string>();
    const unique = mapped.filter((c: any) => { const k = `${c.category}::${c.label.toLowerCase()}::${c.image}`; if (seen.has(k)) return false; seen.add(k); return true; });
    unique.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    if (unique.length === 0) {
      // offline/cached fallback
      try {
        const cached = localStorage.getItem('cachedGameFlashcards');
        if (cached) return JSON.parse(cached);
      } catch {}
    }
    return unique as any;
  }

  getCachedGameFlashcards(): Array<{ id: string; label: string; image: string; category: string; createdAt?: number }> {
    try {
      const raw = localStorage.getItem('cachedGameFlashcards');
      return raw ? JSON.parse(raw) : [];
    } catch { return []; }
  }

  // Deprecated migration helper removed: flat 'flashcards' no longer used

  /**
   * Append a progress entry under users/{uid}/activities/{activityId}/progress
   */
  async addActivityProgress(activityId: string, progress: { correct: number; total: number; durationSec?: number; timestamp?: number }): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const p = this.sanitizeForFirestore({
      correct: Number(progress.correct) || 0,
      total: Number(progress.total) || 0,
      durationSec: progress.durationSec ?? null,
      timestamp: progress.timestamp ?? Date.now(),
      accuracy: (Number(progress.total) > 0) ? Number(progress.correct) / Number(progress.total) : 0
    });

    const id = `p_${Date.now()}_${Math.random().toString(36).slice(2,6)}`;
    await setDoc(doc(this.firestore, 'users', user.uid, 'activities', activityId, 'progress', id), p);
  }

  /** Prevent undefined from being written to Firestore (convert to null or remove) */
  private sanitizeForFirestore<T extends Record<string, any>>(obj: T): T {
    const out: any = {};
    Object.keys(obj || {}).forEach(k => {
      const v = (obj as any)[k];
      if (v === undefined) return; // skip undefined entries
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        out[k] = this.sanitizeForFirestore(v);
      } else {
        out[k] = v === undefined ? null : v;
      }
    });
    return out;
  }

  private async generateUniqueSecurityCode(): Promise<string> {
    // 8-character uppercase alphanumeric code (e.g., 4G8K2MPL)
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const length = 8;
    const generate = () => Array.from({ length }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join('');

    // Ensure uniqueness across both collections
    while (true) {
      const candidate = generate();
      
      // Check securityCodes collection first (public access)
      const securityCodesQuery = query(collection(this.firestore, 'securityCodes'), where('code', '==', candidate));
      const securityCodesSnap = await getDocs(securityCodesQuery);
      
      // Check users collection as fallback
      const usersQuery = query(collection(this.firestore, 'users'), where('securityCode', '==', candidate));
      const usersSnap = await getDocs(usersQuery);
      
      if (securityCodesSnap.empty && usersSnap.empty) return candidate;
      // else loop and try again
    }
  }

  async logout(): Promise<void> {
    // Clear any local caches that could leak between accounts
    try {
      const lastUid = localStorage.getItem('userId');
      localStorage.removeItem('gameSessions'); // legacy key
      if (lastUid) localStorage.removeItem(`gameSessions:${lastUid}`);
      localStorage.removeItem('patientDetails'); // Clear old patient details
      ['peopleCards','placesCards','objectsCards'].forEach(k => localStorage.removeItem(k));
    } catch {}

    await signOut(this.auth);
  }

  getCurrentUser(): User | null {
    // For security code login, we need to handle the case where localStorage has user info
    // but Firebase auth might not be properly set
    const storedUserId = localStorage.getItem('userId');
    const isLoggedIn = localStorage.getItem('userLoggedIn') === 'true';
    
    // If we have a stored user ID from security code login, 
    // and Firebase auth doesn't match, we need to handle this
    if (isLoggedIn && storedUserId) {
      const firebaseUser = this.auth.currentUser;
      
      // If Firebase user doesn't match stored user, return null to force re-authentication
      // This prevents the mock user from interfering with normal Firebase auth
      if (!firebaseUser || firebaseUser.uid !== storedUserId) {
        // For security code login, we'll return null and let the app handle it
        // through localStorage-based authentication
        return null;
      }
      
      return firebaseUser;
    }
    
    return this.auth.currentUser;
  }

  /** Send password reset email */
  async sendPasswordReset(email: string): Promise<void> {
    const auth = this.auth;
    // dynamic import to avoid tree issues
    const mod = await import('@angular/fire/auth');
    await mod.sendPasswordResetEmail(auth as any, email);
  }

  async getUserData(uid: string) {
    const docRef = doc(this.firestore, 'users', uid);
    const docSnap = await getDoc(docRef);
    return docSnap.exists() ? docSnap.data() : null;
  }

  // ===== PATIENT & CAREGIVER PROFILE MANAGEMENT =====

  /**
   * Update user role and profile information
   */
  async updateUserProfile(profileData: {
    role?: 'patient' | 'caregiver' | 'standard';
    patientInfo?: {
      name: string;
      dateOfBirth?: string;
      medicalId?: string;
      notes?: string;
    };
    caregiverInfo?: {
      name: string;
      relationship?: string;
      contactPhone?: string;
      notes?: string;
    };
  }): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const updates: Partial<UserData> = {
      ...profileData,
      lastLoginAt: new Date().toISOString()
    };

    await updateDoc(doc(this.firestore, 'users', user.uid), updates);
  }

  /**
   * Get user profile with role-specific information
   */
  async getUserProfile(uid?: string): Promise<UserData | null> {
    const user = this.getCurrentUser();
    const storedUserId = localStorage.getItem('userId');
    
    // For security code login, use stored user ID if getCurrentUser returns null
    const targetUid = uid || user?.uid || storedUserId;

    if (!targetUid) throw new Error('User not authenticated');

    const docRef = doc(this.firestore, 'users', targetUid);
    const docSnap = await getDoc(docRef);
    return docSnap.exists() ? docSnap.data() as UserData : null;
  }

  /**
   * Set user as patient with patient information
   */
  async setAsPatient(patientInfo: {
    name: string;
    dateOfBirth?: string;
    medicalId?: string;
    notes?: string;
  }): Promise<void> {
    await this.updateUserProfile({
      role: 'patient',
      patientInfo
    });
  }

  /**
   * Set user as caregiver with caregiver information
   */
  async setAsCaregiver(caregiverInfo: {
    name: string;
    relationship?: string;
    contactPhone?: string;
    notes?: string;
  }): Promise<void> {
    await this.updateUserProfile({
      role: 'caregiver',
      caregiverInfo
    });
  }

  /**
   * Set user as standard user (no special role)
   */
  async setAsStandard(): Promise<void> {
    await this.updateUserProfile({
      role: 'standard'
    });
  }

  // Progress tracking methods
  async saveGameSession(sessionData: Omit<GameSession, 'timestamp'>): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const gameSession: GameSession = {
      ...sessionData,
      timestamp: new Date().toISOString()
    };

    // Save to users/{uid}/userProgress/stats/gameSessions/{sessionId}
    await addDoc(
      collection(this.firestore, 'users', user.uid, 'userProgress', 'stats', 'gameSessions'),
      gameSession
    );

    // Also save to localStorage for offline support
    try {
      const localKey = `gameSessions_${user.uid}`;
      const localSessions = JSON.parse(localStorage.getItem(localKey) || '[]');
      localSessions.push(gameSession);
      localStorage.setItem(localKey, JSON.stringify(localSessions));
    } catch (e) {
      console.warn('Failed to cache game session locally:', e);
    }
  }

  async getUserGameSessions(userId?: string): Promise<GameSession[]> {
    const user = this.getCurrentUser();
    const targetUserId = userId || user?.uid;

    if (!targetUserId) throw new Error('User not authenticated');

    const q = query(
      collection(this.firestore, 'users', targetUserId, 'userProgress', 'stats', 'gameSessions'),
      orderBy('timestamp', 'desc'),
      limit(100)
    );

    const querySnapshot = await getDocs(q);
    return querySnapshot.docs.map(doc => doc.data() as GameSession);
  }

  /** Realtime subscription to user's game sessions */
  subscribeToGameSessions(onChange: (sessions: GameSession[]) => void): Unsubscribe {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');
    const colRef = collection(this.firestore, 'users', user.uid, 'userProgress', 'stats', 'gameSessions');
    const qy = query(colRef, orderBy('timestamp', 'desc'), limit(500));
    return onSnapshot(qy, (snap) => {
      const list = snap.docs.map(d => d.data() as GameSession);
      onChange(list);
    });
  }

  /** Update a flashcard under users/{uid}/flashcards/{cardId} */
  async updateFlashcard(cardId: string, updates: Partial<Record<string, any>>): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');
    await updateDoc(doc(this.firestore, 'users', user.uid, 'flashcards', cardId), this.sanitizeForFirestore(updates));
  }

  /** Update a flashcard in structured userFlashcards path */
  async updateStructuredFlashcard(cardId: string, category: string, updates: Partial<Record<string, any>>): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const sanitized = this.sanitizeForFirestore(updates);
    await updateDoc(doc(this.firestore, 'users', user.uid, 'userFlashcards', category, 'cards', cardId), sanitized);

    // Notify UI to refresh cross-views (same-device event)
    try { window.dispatchEvent(new CustomEvent('flashcard-updated', { detail: { cardId, category, updates } })); } catch {}
  }

  /** Delete a flashcard from structured userFlashcards path */
  async deleteFlashcard(cardId: string, category?: string): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    // If category is provided, delete from structured path
    if (category) {
      try {
        await deleteDoc(doc(this.firestore, 'users', user.uid, 'userFlashcards', category, 'cards', cardId));
        // Notify UI to refresh cross-views (same-device event)
        try { window.dispatchEvent(new CustomEvent('flashcard-deleted', { detail: { cardId, category } })); } catch {}
        return;
      } catch (e) {
        console.warn('Failed to delete from structured path:', e);
      }
    }

    // Fallback: try to delete from old path
    const batch = writeBatch(this.firestore);

    // Delete the flashcard itself
    batch.delete(doc(this.firestore, 'users', user.uid, 'flashcards', cardId));

    // Delete any activities referencing this card (and their progress subcollections)
    const actsQ = query(collection(this.firestore, 'users', user.uid, 'activities'), where('cardId', '==', cardId));
    const actsSnap = await getDocs(actsQ);
    for (const a of actsSnap.docs) {
      // Delete progress subcollection entries
      const progSnap = await getDocs(collection(this.firestore, 'users', user.uid, 'activities', a.id, 'progress'));
      progSnap.docs.forEach(p => batch.delete(p.ref));
      // Delete the activity doc
      batch.delete(a.ref);
    }

    await batch.commit();

    // Notify UI to refresh cross-views (same-device event)
    try { window.dispatchEvent(new CustomEvent('flashcard-deleted', { detail: { cardId } })); } catch {}
  }

  async deleteFlashcardsByCategory(categoryName: string): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    try {
      // Query all flashcards in the category
      const cardsRef = collection(this.firestore, 'users', user.uid, 'userFlashcards', categoryName, 'cards');
      const cardsSnapshot = await getDocs(cardsRef);
      
      // Delete all flashcards in the category
      const batch = writeBatch(this.firestore);
      cardsSnapshot.forEach((doc) => {
        batch.delete(doc.ref);
      });
      
      await batch.commit();
      console.log(`✅ Deleted ${cardsSnapshot.size} flashcards from category: ${categoryName}`);
      
      // Notify UI to refresh cross-views
      try { 
        window.dispatchEvent(new CustomEvent('category-deleted', { detail: { categoryName } })); 
      } catch {}
    } catch (error) {
      console.error('Failed to delete flashcards by category:', error);
      throw error;
    }
  }

  async saveUserProgress(progressData: Partial<UserProgress>): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const updatedProgress = {
      ...progressData,
      lastUpdated: new Date().toISOString()
    };

    await setDoc(
      doc(this.firestore, 'users', user.uid, 'userProgress', 'stats'),
      updatedProgress,
      { merge: true }
    );
  }

  async getUserProgress(userId?: string): Promise<UserProgress | null> {
    const user = this.getCurrentUser();
    const targetUserId = userId || user?.uid;

    if (!targetUserId) throw new Error('User not authenticated');

    const docRef = doc(this.firestore, 'users', targetUserId, 'userProgress', 'stats');
    const docSnap = await getDoc(docRef);
    return docSnap.exists() ? docSnap.data() as UserProgress : null;
  }

  // ===== VIDEOS (Cloudinary + Firestore metadata) =====
  
  /** Upload video to Cloudinary with metadata stored in Cloudinary context */
  async uploadVideoToCloudinary(file: File, title?: string): Promise<{
    id: string;
    cloudinaryPublicId: string;
    videoUrl: string;
    thumbnailUrl: string;
    duration?: number;
    createdAt: number;
    title?: string;
  }> {
    const user = this.getCurrentUser();
    console.log('🔥 uploadVideoToCloudinary - Current user:', user?.uid || 'NO USER');
    
    if (!user) {
      console.error('❌ uploadVideoToCloudinary - User not authenticated');
      throw new Error('User not authenticated');
    }

    try {
      console.log('🔥 uploadVideoToCloudinary - Starting upload to Cloudinary...');
      
      // Upload to Cloudinary with metadata in context
      const cloudinaryResult = await this.cloudinaryService.uploadVideo(file, {
        title: title || file.name || 'Untitled Video',
        folder: `alala/users/${user.uid}/videos`,
        userId: user.uid,
        description: `Video uploaded by ${user.uid}`
      });
      
      console.log('🔥 uploadVideoToCloudinary - Cloudinary upload successful:', cloudinaryResult);
      
      // Generate unique ID for Firestore
      const id = `vid_${Date.now()}_${Math.random().toString(36).slice(2,8)}`;
      
      // Save metadata to Firestore
      const metadata = {
        id,
        userId: user.uid,
        cloudinaryPublicId: cloudinaryResult.publicId,
        videoUrl: cloudinaryResult.secureUrl,
        thumbnailUrl: cloudinaryResult.secureUrl, // Use video URL as thumbnail for now
        title: title || file.name || 'Untitled Video',
        duration: cloudinaryResult.duration,
        createdAt: Date.now(),
        width: cloudinaryResult.width,
        height: cloudinaryResult.height
      };
      
      console.log('🔥 uploadVideoToCloudinary - Saving metadata to Firestore:', metadata);
      console.log('🔥 Video URL:', cloudinaryResult.secureUrl);
      console.log('🔥 Thumbnail URL (using video URL):', cloudinaryResult.secureUrl);
      await runInInjectionContext(this.injector, async () => {
        await setDoc(doc(this.firestore, 'videoMemories', id), this.sanitizeForFirestore(metadata));
      });
      
      console.log('🔥 uploadVideoToCloudinary - Upload complete');
      return {
        id,
        cloudinaryPublicId: cloudinaryResult.publicId,
        videoUrl: cloudinaryResult.secureUrl,
        thumbnailUrl: cloudinaryResult.secureUrl, // Use video URL as thumbnail for now
        duration: cloudinaryResult.duration,
        createdAt: metadata.createdAt,
        title: metadata.title
      };
    } catch (error) {
      console.error('❌ uploadVideoToCloudinary - Upload failed:', error);
      throw error;
    }
  }

  /** Upload video using Cloudinary with proper CORS handling */
  async uploadVideoToCloudinaryFixed(file: File, title?: string): Promise<{
    id: string;
    cloudinaryPublicId: string;
    videoUrl: string;
    thumbnailUrl: string;
    duration?: number;
    createdAt: number;
    title?: string;
  }> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    try {
      console.log('🔥 uploadVideoToCloudinaryFixed - Current user:', user.uid);
      console.log('🔥 uploadVideoToCloudinaryFixed - Starting Cloudinary upload...');
      
      // Upload to Cloudinary using the existing service
      const cloudinaryResult = await this.cloudinaryService.uploadVideo(file, {
        title: title || file.name || 'Untitled Video',
        folder: `alala/users/${user.uid}/videos`,
        userId: user.uid,
        description: `Video uploaded by ${user.uid}`
      });
      
      console.log('🔥 uploadVideoToCloudinaryFixed - Cloudinary upload successful:', cloudinaryResult);
      
      // Generate unique ID for Firestore
      const id = `vid_${Date.now()}_${Math.random().toString(36).slice(2,8)}`;
      
      // Save metadata to Firestore
      const metadata = {
        id,
        userId: user.uid,
        cloudinaryPublicId: cloudinaryResult.publicId,
        videoUrl: cloudinaryResult.secureUrl,
        thumbnailUrl: cloudinaryResult.secureUrl, // Use video URL as thumbnail for now
        title: title || file.name || 'Untitled Video',
        duration: cloudinaryResult.duration,
        createdAt: Date.now(),
        width: cloudinaryResult.width,
        height: cloudinaryResult.height
      };
      
      console.log('🔥 uploadVideoToCloudinaryFixed - Saving metadata to Firestore subcollection:', metadata);
      
      try {
        await runInInjectionContext(this.injector, async () => {
          // Store each video as its own document in a subcollection
          // Path: users/{userId}/videoMemories/{videoId}
          const videoDocRef = doc(this.firestore, `users/${user.uid}/videoMemories`, id);
          console.log('🔥 Setting document at path:', `users/${user.uid}/videoMemories/${id}`);
          
          const sanitizedData = this.sanitizeForFirestore(metadata);
          console.log('🔥 Sanitized data:', sanitizedData);
          
          await setDoc(videoDocRef, sanitizedData);
          console.log('✅ Document saved successfully to Firestore subcollection');
          
          // Also verify the document was created
          const verifyDoc = await getDoc(videoDocRef);
          if (verifyDoc.exists()) {
            console.log('✅ Verification: Document exists in subcollection');
          } else {
            console.error('❌ Verification failed: Document not found in subcollection');
            throw new Error('Document verification failed');
          }
        });
        
        console.log('🔥 uploadVideoToCloudinaryFixed - Upload complete');
      } catch (firestoreError) {
        console.error('❌ Firestore save failed:', firestoreError);
        throw new Error(`Failed to save video metadata to Firebase: ${firestoreError}`);
      }
      return {
        id,
        cloudinaryPublicId: cloudinaryResult.publicId,
        videoUrl: cloudinaryResult.secureUrl,
        thumbnailUrl: cloudinaryResult.secureUrl,
        duration: cloudinaryResult.duration,
        createdAt: metadata.createdAt,
        title: metadata.title
      };
    } catch (error) {
      console.error('❌ uploadVideoToCloudinaryFixed - Upload failed:', error);
      throw error;
    }
  }

  /** Generate thumbnail using Cloudinary from a video URL */
  private async generateThumbnailFromVideo(videoUrl: string, fileName: string): Promise<string> {
    try {
      // Use Cloudinary's URL transformation to generate thumbnail
      const cloudName = 'doypcw87t';
      const thumbnailUrl = `https://res.cloudinary.com/${cloudName}/image/fetch/w_300,h_auto,c_scale,f_jpg,q_auto/${encodeURIComponent(videoUrl)}`;
      
      // Test if the thumbnail URL works
      const response = await fetch(thumbnailUrl, { method: 'HEAD' });
      if (response.ok) {
        return thumbnailUrl;
      } else {
        throw new Error('Thumbnail generation failed');
      }
    } catch (error) {
      console.warn('⚠️ Cloudinary thumbnail generation failed:', error);
      throw error;
    }
  }

  /** Delete video using hybrid approach: Firebase Storage + Firestore */
  async deleteVideoFromFirebaseStorage(videoId: string): Promise<boolean> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    try {
      console.log('🗑️ deleteVideoFromFirebaseStorage - Deleting video:', videoId);
      
      // Get video metadata from Firestore first
      const docSnap = await runInInjectionContext(this.injector, async () => {
        const docRef = doc(this.firestore, 'videoMemories', videoId);
        return await getDoc(docRef);
      });
      
      if (!docSnap.exists()) {
        console.warn('⚠️ Video document not found in Firestore');
        return false;
      }
      
      const metadata = docSnap.data() as any;
      console.log('🗑️ Video metadata:', metadata);
      
      // Delete from Firebase Storage if storagePath exists
      if (metadata.storagePath) {
        try {
          console.log('🗑️ Deleting from Firebase Storage:', metadata.storagePath);
          const storageRef = ref(this.storage, metadata.storagePath);
          await deleteObject(storageRef);
          console.log('✅ Firebase Storage file deleted successfully');
        } catch (storageError) {
          console.warn('⚠️ Firebase Storage deletion failed:', storageError);
          console.log('💡 Video may still exist in Firebase Storage');
        }
      } else {
        console.warn('⚠️ No storagePath found in metadata');
      }
      
      // Always delete from Firestore
      console.log('🗑️ Deleting from Firestore:', videoId);
      await runInInjectionContext(this.injector, async () => {
        const docRef = doc(this.firestore, 'videoMemories', videoId);
        await deleteDoc(docRef);
      });
      console.log('🗑️ Firestore document deleted successfully');
      
      console.log('✅ Hybrid deletion complete');
      return true;
    } catch (error) {
      console.error('❌ deleteVideoFromFirebaseStorage - Deletion failed:', error);
      return false;
    }
  }

  /** Delete video from both Cloudinary and Firestore */
  async deleteVideoFromCloudinary(videoId: string): Promise<boolean> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    try {
      console.log('🗑️ deleteVideoFromCloudinary - Deleting video:', videoId);
      
      // Get video metadata from Firestore subcollection first
      const docSnap = await runInInjectionContext(this.injector, async () => {
        // Use subcollection path: users/{userId}/videoMemories/{videoId}
        const videoDocRef = doc(this.firestore, `users/${user.uid}/videoMemories`, videoId);
        return await getDoc(videoDocRef);
      });
      
      if (!docSnap.exists()) {
        console.warn('⚠️ Video document not found in Firestore subcollection');
        return false;
      }
      
      const metadata = docSnap.data() as any;
      console.log('🗑️ Video metadata:', metadata);
      
      // Try to delete from Cloudinary if publicId exists
      let cloudinaryDeleted = false;
      if (metadata.cloudinaryPublicId) {
        console.log('🗑️ Attempting to delete from Cloudinary:', metadata.cloudinaryPublicId);
        try {
          cloudinaryDeleted = await this.cloudinaryService.deleteVideo(metadata.cloudinaryPublicId);
          console.log('🗑️ Cloudinary deletion result:', cloudinaryDeleted);
          
          if (cloudinaryDeleted) {
            console.log('✅ Video successfully deleted from Cloudinary');
          } else {
            console.warn('⚠️ Cloudinary deletion failed - video may still exist in Cloudinary');
            console.log('💡 This could be due to CORS restrictions or authentication issues');
            console.log('💡 You may need to delete the video manually from Cloudinary dashboard');
          }
        } catch (cloudinaryError) {
          console.warn('⚠️ Cloudinary deletion failed with error:', cloudinaryError);
          console.log('💡 Video will be removed from app but may remain in Cloudinary');
          cloudinaryDeleted = false;
        }
      } else {
        console.warn('⚠️ No cloudinaryPublicId found in metadata');
      }
      
      // Always delete from Firestore subcollection regardless of Cloudinary result
      console.log('🗑️ Deleting from Firestore subcollection:', videoId);
      await runInInjectionContext(this.injector, async () => {
        const videoDocRef = doc(this.firestore, `users/${user.uid}/videoMemories`, videoId);
        await deleteDoc(videoDocRef);
      });
      console.log('🗑️ Firestore document deleted successfully');
      
      // Show appropriate message based on Cloudinary deletion result
      if (!cloudinaryDeleted && metadata.cloudinaryPublicId) {
        console.warn('⚠️ Video removed from app but may still exist in Cloudinary');
        console.log('💡 Due to browser limitations, Cloudinary deletion requires proper CORS configuration');
        console.log('💡 To completely remove from Cloudinary, use the Cloudinary dashboard');
        console.log('💡 The video is no longer visible in your app');
      }
      
      return true;
    } catch (error) {
      console.error('❌ deleteVideoFromCloudinary - Deletion failed:', error);
      return false;
    }
  }

  /** Update video metadata in both Cloudinary and Firestore */
  async updateVideoMetadata(videoId: string, updates: { title?: string; description?: string }): Promise<boolean> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    try {
      console.log('📝 updateVideoMetadata - Updating video:', videoId, updates);
      
      // Get current metadata from Firestore subcollection
      const videoDocRef = doc(this.firestore, `users/${user.uid}/videoMemories`, videoId);
      const docSnap = await getDoc(videoDocRef);
      
      if (!docSnap.exists()) {
        console.warn('⚠️ Video document not found in subcollection');
        return false;
      }
      
      const currentMetadata = docSnap.data() as any;
      console.log('📝 Current video metadata:', currentMetadata);
      
      // Update Cloudinary metadata if publicId exists
      let cloudinaryUpdated = false;
      if (currentMetadata.cloudinaryPublicId && (updates.title || updates.description)) {
        console.log('📝 Attempting to update Cloudinary metadata...');
        try {
          cloudinaryUpdated = await this.cloudinaryService.updateVideoMetadata(currentMetadata.cloudinaryPublicId, {
            title: updates.title,
            description: updates.description
          });
          console.log('📝 Cloudinary metadata update result:', cloudinaryUpdated);
        } catch (error) {
          console.warn('⚠️ Cloudinary metadata update failed:', error);
          console.log('💡 Continuing with Firestore update only');
        }
      }
      
      // Update Firestore subcollection document directly
      await updateDoc(videoDocRef, {
        ...this.sanitizeForFirestore(updates),
        updatedAt: Date.now()
      });
      
      console.log('📝 updateVideoMetadata - Update complete');
      return true;
    } catch (error) {
      console.error('❌ updateVideoMetadata - Update failed:', error);
      return false;
    }
  }

  /** Get all videos for current user from Cloudinary (Cloudinary-centric approach) */
  async getCloudinaryVideos(): Promise<any[]> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    try {
      console.log('📋 Getting videos from Cloudinary for user:', user.uid);
      
      // Get videos directly from Cloudinary
      const videos = await this.cloudinaryService.getUserVideos(user.uid);
      
      console.log('📋 Retrieved videos from Cloudinary:', videos.length);
      return videos;
    } catch (error) {
      console.error('❌ Failed to get videos from Cloudinary:', error);
      return [];
    }
  }

  /** Subscribe to videos (Hybrid approach: Firestore + Cloudinary metadata) */
  subscribeToCloudinaryVideos(onChange: (videos: any[]) => void): () => void {
    const user = this.getCurrentUser();
    
    if (!user) {
      console.warn('⚠️ subscribeToCloudinaryVideos - User not authenticated');
      onChange([]);
      return () => {}; // Return empty unsubscribe function
    }

    console.log('🔥 subscribeToCloudinaryVideos - Setting up Firestore subscription for user:', user.uid);
    
    // Use Firestore subscription as primary source
    return this.subscribeToVideos(onChange);
  }

  /** Sync videos between Cloudinary and Firestore */
  async syncVideosWithCloudinary(): Promise<{
    added: number;
    updated: number;
    deleted: number;
  }> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    try {
      console.log('🔄 Starting video synchronization for user:', user.uid);
      
      // Get current Firestore videos
      const firestoreVideos = await this.debugGetVideos();
      
      // Try to sync with Cloudinary (will handle CORS gracefully)
      console.log('🔄 Attempting Cloudinary sync...');
      let syncResult: {
        toAdd: any[];
        toUpdate: any[];
        toDelete: any[];
      };
      
      try {
        syncResult = await this.cloudinaryService.syncVideosWithFirestore(user.uid, firestoreVideos);
        console.log('✅ Cloudinary sync completed successfully');
      } catch (error) {
        console.warn('⚠️ Cloudinary sync failed, operating in Firestore-only mode:', error);
        syncResult = {
          toAdd: [],
          toUpdate: [],
          toDelete: []
        };
      }
      
      let added = 0;
      let updated = 0;
      let deleted = 0;
      
      // Add missing videos to Firestore
      for (const videoToAdd of syncResult.toAdd) {
        try {
          const id = `vid_${Date.now()}_${Math.random().toString(36).slice(2,8)}`;
          const metadata = {
            id,
            userId: user.uid,
            cloudinaryPublicId: videoToAdd.cloudinaryPublicId,
            videoUrl: videoToAdd.videoUrl,
            thumbnailUrl: videoToAdd.thumbnailUrl,
            title: videoToAdd.title,
            duration: videoToAdd.duration,
            width: videoToAdd.width,
            height: videoToAdd.height,
            createdAt: videoToAdd.createdAt
          };
          
          await setDoc(doc(this.firestore, 'videoMemories', id), this.sanitizeForFirestore(metadata));
          added++;
          console.log('✅ Added video to Firestore:', videoToAdd.title);
        } catch (error) {
          console.error('❌ Failed to add video to Firestore:', error);
        }
      }
      
      // Update existing videos in Firestore
      for (const videoToUpdate of syncResult.toUpdate) {
        try {
          await updateDoc(doc(this.firestore, 'videoMemories', videoToUpdate.id), {
            title: videoToUpdate.title
          });
          updated++;
          console.log('✅ Updated video in Firestore:', videoToUpdate.title);
        } catch (error) {
          console.error('❌ Failed to update video in Firestore:', error);
        }
      }
      
      // Delete videos from Firestore that no longer exist in Cloudinary
      for (const videoToDelete of syncResult.toDelete) {
        try {
          await deleteDoc(doc(this.firestore, 'videoMemories', videoToDelete.id));
          deleted++;
          console.log('✅ Deleted video from Firestore:', videoToDelete.title);
        } catch (error) {
          console.error('❌ Failed to delete video from Firestore:', error);
        }
      }
      
      console.log('🔄 Synchronization complete:', { added, updated, deleted });
      return { added, updated, deleted };
    } catch (error) {
      console.error('❌ Failed to sync videos:', error);
      return { added: 0, updated: 0, deleted: 0 };
    }
  }

  /** Force sync videos on app startup or manual refresh */
  async forceSyncVideos(): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) return;

    try {
      console.log('🔄 Force syncing videos...');
      const result = await this.syncVideosWithCloudinary();
      
      if (result.added > 0 || result.updated > 0 || result.deleted > 0) {
        console.log('🔄 Sync completed with changes:', result);
        // Trigger UI refresh by dispatching event
        window.dispatchEvent(new CustomEvent('videos-synced', { detail: result }));
      } else {
        console.log('🔄 Sync completed - no changes needed');
      }
    } catch (error) {
      console.error('❌ Force sync failed:', error);
    }
  }

  // ===== VIDEOS (Firebase Storage + Firestore metadata) =====
  /** Upload a user video to Firebase Storage and create metadata under users/{uid}/videos */
  async uploadUserVideo(file: Blob, label?: string): Promise<{ id: string; downloadURL: string; createdAt: number; storagePath: string; label?: string; }> {
    const user = this.getCurrentUser();
    console.log('🔥 uploadUserVideo - Current user:', user?.uid || 'NO USER');
    
    if (!user) {
      console.error('❌ uploadUserVideo - User not authenticated');
      throw new Error('User not authenticated');
    }

    console.log('🔥 uploadUserVideo - Starting upload for user:', user.uid);
    console.log('🔥 uploadUserVideo - File info:', { 
      size: file.size, 
      type: file.type, 
      label: label 
    });

    const id = `vid_${Date.now()}_${Math.random().toString(36).slice(2,8)}`;
    const path = `videos/${id}.mp4`;
    const storageRef = ref(this.storage, `users/${user.uid}/${path}`);
    
    console.log('🔥 uploadUserVideo - Storage path:', `users/${user.uid}/${path}`);
    
    try {
      console.log('🔥 uploadUserVideo - Uploading to Firebase Storage...');
      const snapshot = await uploadBytes(storageRef, file);
      console.log('🔥 uploadUserVideo - Upload successful, getting download URL...');
      
      const url = await getDownloadURL(snapshot.ref);
      console.log('🔥 uploadUserVideo - Download URL obtained:', url);

      const meta = { 
        id, 
        userId: user.uid, 
        storagePath: path, 
        downloadURL: url, 
        label: label || null, 
        createdAt: Date.now() 
      } as any;
      
      console.log('🔥 uploadUserVideo - Saving metadata to Firestore:', meta);
      await setDoc(doc(this.firestore, 'users', user.uid, 'videos', id), this.sanitizeForFirestore(meta));
      console.log('🔥 uploadUserVideo - Metadata saved successfully');
      
      const result = { id, downloadURL: url, createdAt: meta.createdAt, storagePath: path, label };
      console.log('🔥 uploadUserVideo - Upload complete:', result);
      return result;
    } catch (error) {
      console.error('❌ uploadUserVideo - Upload failed:', error);
      throw error;
    }
  }

  /** WEBHOOK-ENHANCED universal deletion - deletes from all platforms with webhook support */
  async universalDeleteVideo(videoId: string): Promise<boolean> {
    const user = this.getCurrentUser();
    if (!user) return false;

    try {
      console.log('🗑️ WEBHOOK-ENHANCED universal deletion triggered for video:', videoId);
      
      // Get video metadata from Firebase first
      const firebaseVideos = await this.debugGetVideos();
      const videoToDelete = firebaseVideos.find(video => video.id === videoId);
      
      if (!videoToDelete) {
        console.log('⚠️ Video not found in Firebase:', videoId);
        return false;
      }
      
      console.log('🗑️ Video found, proceeding with WEBHOOK-ENHANCED universal deletion:', videoToDelete.label);
      
      // Step 1: Delete from Firebase FIRST for immediate UI update
      console.log('🗑️ Deleting from Firebase first for immediate UI update:', videoId);
      const firebaseDeleted = await this.deleteVideoFromFirebase(videoId);
      console.log('🗑️ Firebase deletion result:', firebaseDeleted);
      
      // Step 2: Trigger immediate UI update
      console.log('🗑️ Triggering immediate UI update for deleted video');
      try {
        window.dispatchEvent(new CustomEvent('video-deleted-universal', { 
          detail: { videoId, cloudinaryDeleted: false, firebaseDeleted } 
        }));
      } catch (e) {
        console.warn('⚠️ Could not dispatch universal deletion event:', e);
      }
      
      // Step 3: Try Cloudinary deletion (will be handled by Firestore trigger if CORS fails)
      let cloudinaryDeleted = false;
      if (videoToDelete.cloudinaryPublicId) {
        try {
          console.log('🗑️ Attempting Cloudinary deletion (will fallback to Firestore trigger if CORS fails):', videoToDelete.cloudinaryPublicId);
          cloudinaryDeleted = await this.cloudinaryService.deleteVideo(videoToDelete.cloudinaryPublicId);
          console.log('🗑️ Cloudinary deletion result:', cloudinaryDeleted);
          
          if (!cloudinaryDeleted) {
            console.log('💡 Cloudinary deletion failed due to CORS - Firestore trigger will handle it automatically');
          }
          
          // Update the UI event with Cloudinary result
          try {
            window.dispatchEvent(new CustomEvent('video-deleted-universal', { 
              detail: { videoId, cloudinaryDeleted, firebaseDeleted } 
            }));
          } catch (e) {
            console.warn('⚠️ Could not dispatch updated deletion event:', e);
          }
        } catch (error) {
          console.log('💡 Cloudinary deletion failed due to CORS - Firestore trigger will handle it automatically:', error);
        }
      }
      
      const success = firebaseDeleted; // Firebase deletion is the most important for UI
      console.log(`✅ WEBHOOK-ENHANCED universal deletion complete: ${success ? 'SUCCESS' : 'FAILED'}`);
      return success;
      
    } catch (error) {
      console.error('❌ WEBHOOK-ENHANCED universal deletion failed:', error);
      return false;
    }
  }

  /** Delete video from Firebase only */
  private async deleteVideoFromFirebase(videoId: string): Promise<boolean> {
    const user = this.getCurrentUser();
    if (!user) return false;

    try {
      console.log('🗑️ deleteVideoFromFirebase - Deleting video:', videoId);
      
      // Delete from subcollection: users/{userId}/videoMemories/{videoId}
      const videoDocRef = doc(this.firestore, `users/${user.uid}/videoMemories`, videoId);
      
      // Check if document exists first
      const docSnap = await getDoc(videoDocRef);
      if (!docSnap.exists()) {
        console.log('⚠️ Video document not found in Firebase:', videoId);
        return false;
      }
      
      // Delete the document
      await deleteDoc(videoDocRef);
      console.log('✅ Video deleted from Firebase subcollection:', videoId);
      
      return true;
      
    } catch (error) {
      console.error('❌ Failed to delete video from Firebase:', error);
      return false;
    }
  }

  /** Detect videos deleted from Cloudinary and trigger universal deletion - ULTRA AGGRESSIVE MODE */
  async detectAndSyncCloudinaryDeletions(): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) return;

    try {
      console.log('🔍 ULTRA AGGRESSIVE Cloudinary deletion detection...');
      
      // Get current videos from Firebase
      const firebaseVideos = await this.debugGetVideos();
      console.log('🔄 Firebase videos to check:', firebaseVideos.length);
      
      if (firebaseVideos.length === 0) {
        console.log('✅ No Firebase videos to check');
        return;
      }
      
      const videosToDelete: any[] = [];
      
      // Check each video individually by trying to access its URL - ULTRA AGGRESSIVE CHECK
      for (const firebaseVideo of firebaseVideos) {
        if (!firebaseVideo.downloadURL && !firebaseVideo.videoURL) {
          console.log('⚠️ Video has no URL, skipping:', firebaseVideo.id);
          continue;
        }
        
        const videoUrl = firebaseVideo.downloadURL || firebaseVideo.videoURL;
        
        try {
          // Try to fetch the video URL to see if it still exists - ULTRA AGGRESSIVE CHECK
          const response = await fetch(videoUrl, { method: 'HEAD' });
          if (!response.ok) {
            console.log('🗑️ Video not found (404/403), marking for ULTRA AGGRESSIVE deletion:', firebaseVideo.id);
            videosToDelete.push(firebaseVideo);
          } else {
            // Only log every 1000th check to reduce console spam
            if (Math.random() < 0.001) {
              console.log('✅ Video still exists:', firebaseVideo.id);
            }
          }
        } catch (error) {
          console.log('⚠️ Error checking video URL, assuming it exists:', firebaseVideo.id);
        }
      }
      
      if (videosToDelete.length === 0) {
        // Only log every 1000th check to reduce console spam
        if (Math.random() < 0.001) {
          console.log('✅ No videos need ULTRA AGGRESSIVE deletion');
        }
        return;
      }
      
      console.log('🔄 Videos to delete from all platforms (ULTRA AGGRESSIVE):', videosToDelete.length);
      
      // Trigger universal deletion for each video IMMEDIATELY - ULTRA AGGRESSIVE
      for (const videoToDelete of videosToDelete) {
        console.log('🗑️ Triggering ULTRA AGGRESSIVE universal deletion for:', videoToDelete.id);
        await this.universalDeleteVideo(videoToDelete.id);
        
        // NO DELAY - immediate processing
      }
      
      console.log(`✅ ULTRA AGGRESSIVE universal deletion triggered for ${videosToDelete.length} videos`);
      
      // Dispatch immediate UI refresh event
      try {
        window.dispatchEvent(new CustomEvent('ultra-aggressive-ui-refresh', { 
          detail: { deletedCount: videosToDelete.length, deletedIds: videosToDelete.map(v => v.id) } 
        }));
      } catch (e) {
        console.warn('⚠️ Could not dispatch ultra-aggressive UI refresh event:', e);
      }
      
    } catch (error) {
      console.error('❌ Failed to detect Cloudinary deletions (ULTRA AGGRESSIVE):', error);
    }
  }

  /** Sync deletions from Cloudinary to Firebase - removes videos that no longer exist in Cloudinary */
  async syncDeletionsFromCloudinary(): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) return;

    try {
      console.log('🔄 Starting deletion sync from Cloudinary...');
      
      // Get current videos from Firebase
      const firebaseVideos = await this.debugGetVideos();
      console.log('🔄 Firebase videos:', firebaseVideos.length);
      
      if (firebaseVideos.length === 0) {
        console.log('✅ No Firebase videos to sync');
        return;
      }
      
      // Get videos from Cloudinary
      const cloudinaryVideos = await this.cloudinaryService.getUserVideos(user.uid);
      console.log('🔄 Cloudinary videos:', cloudinaryVideos.length);
      
      // Create a set of Cloudinary public IDs for quick lookup
      const cloudinaryPublicIds = new Set(cloudinaryVideos.map(video => video.cloudinaryPublicId));
      
      // Find videos that exist in Firebase but not in Cloudinary
      const videosToDelete = firebaseVideos.filter(firebaseVideo => {
        if (!firebaseVideo.cloudinaryPublicId) return false;
        return !cloudinaryPublicIds.has(firebaseVideo.cloudinaryPublicId);
      });
      
      console.log('🔄 Videos to delete from Firebase:', videosToDelete.length);
      
      if (videosToDelete.length === 0) {
        console.log('✅ No videos need deletion sync');
        return;
      }
      
      // Get the current videoMemories document
      const videoMemoriesDocRef = doc(this.firestore, `users/${user.uid}/userFlashcards/videoMemories`);
      const docSnap = await getDoc(videoMemoriesDocRef);
      
      if (!docSnap.exists()) {
        console.log('⚠️ No videoMemories document found');
        return;
      }
      
      const data = docSnap.data() as any;
      const videos = data['videos'] || [];
      
      // Remove deleted videos from the array
      const updatedVideos = videos.filter((video: any) => {
        return !videosToDelete.some(deletedVideo => deletedVideo.id === video.id);
      });
      
      // Update the document with the filtered videos array
      await setDoc(videoMemoriesDocRef, {
        videos: updatedVideos
      }, { merge: true });
      
      console.log(`✅ Synced ${videosToDelete.length} deletions from Cloudinary to Firebase`);
      
      // Log which videos were deleted
      videosToDelete.forEach(video => {
        console.log(`🗑️ Deleted from Firebase: ${video.id} (${video.label})`);
      });
      
      // Dispatch an event so UI can remove deleted videos immediately
      try {
        const deletedIds = videosToDelete.map(v => v.id);
        window.dispatchEvent(new CustomEvent('videos-synced', { detail: { added: 0, updated: 0, deleted: deletedIds.length, deletedIds } }));
      } catch (e) {
        // ignore
      }
      
    } catch (error) {
      console.error('❌ Failed to sync deletions from Cloudinary:', error);
    }
  }

  /** Migrate existing videos to use correct URLs */
  async migrateVideoUrls(): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) return;

    try {
      console.log('🔄 Starting video URL migration...');
      
      const videosSnapshot = await runInInjectionContext(this.injector, async () => {
        // Use nested path: users/{userId}/userFlashcards/videoMemories (as a document)
        const videoMemoriesDocRef = doc(this.firestore, `users/${user.uid}/userFlashcards/videoMemories`);
        return await getDoc(videoMemoriesDocRef);
      });

      if (!videosSnapshot.exists()) {
        console.log('✅ No videoMemories document found - no migration needed');
        return;
      }

      const data = videosSnapshot.data() as any;
      const videos = data['videos'] || [];
      
      if (videos.length === 0) {
        console.log('✅ No videos found in document - no migration needed');
        return;
      }

      const batch = writeBatch(this.firestore);
      let updateCount = 0;
      let hasUpdates = false;

      videos.forEach((videoData: any, index: number) => {
        // Check if this video has old URL format (either thumbnail or video URL)
        const hasOldThumbnail = videoData['thumbnailUrl'] && (
          videoData['thumbnailUrl'].includes('/image/upload/format_jpg/') ||
          videoData['thumbnailUrl'].includes('/video/upload/v')
        );
        
        const hasOldVideoUrl = videoData['videoUrl'] && videoData['videoUrl'].includes('/video/upload/v');
        
        if (hasOldThumbnail || hasOldVideoUrl) {
          console.log('🔄 Migrating video:', videoData.id);
          console.log('  - Old thumbnailUrl:', videoData['thumbnailUrl']);
          console.log('  - Old videoUrl:', videoData['videoUrl']);
          
          // Get the correct video URL from Cloudinary using the public ID
          const publicId = videoData['cloudinaryPublicId'];
          let correctVideoUrl = '';
          
          if (publicId) {
            // Generate the correct Cloudinary URL without version
            correctVideoUrl = `https://res.cloudinary.com/doypcw87t/video/upload/${publicId}.mp4`;
          } else {
            // Fallback to existing URL if no public ID
            correctVideoUrl = videoData['videoUrl'] || videoData['downloadURL'] || videoData['videoURL'];
          }
          
          console.log('  - New videoUrl:', correctVideoUrl);
          
          // Update the video in the array
          videos[index] = {
            ...videoData,
            thumbnailUrl: correctVideoUrl,
            videoUrl: correctVideoUrl
          };
          
          updateCount++;
          hasUpdates = true;
        }
      });

      if (hasUpdates) {
        // Update the document with the migrated videos array
        const videoMemoriesDocRef = doc(this.firestore, `users/${user.uid}/userFlashcards/videoMemories`);
        batch.set(videoMemoriesDocRef, {
          videos: videos
        }, { merge: true });
        
        await batch.commit();
        console.log(`✅ Migrated ${updateCount} videos to use correct URLs`);
      } else {
        console.log('✅ No videos need migration');
      }
    } catch (error) {
      console.error('❌ Migration failed:', error);
    }
  }

  /** Subscribe to user's videos metadata for realtime updates - SUBSCOLLECTION APPROACH */
  subscribeToVideos(onChange: (videos: Array<{ id: string; downloadURL: string; label?: string; createdAt: number }>) => void): Unsubscribe {
    const user = this.getCurrentUser();
    console.log('🔥 subscribeToVideos - Current user:', user?.uid || 'NO USER');
    
    if (!user) {
      console.warn('⚠️ subscribeToVideos - User not authenticated, returning empty subscription');
      // Return a subscription that immediately calls onChange with empty array
      // This prevents errors while allowing the component to continue functioning
      setTimeout(() => {
        console.log('🔥 subscribeToVideos - Calling onChange with empty array (no user)');
        onChange([]);
      }, 0);
      
      // Return a dummy unsubscribe function
      return () => {
        console.log('🔥 subscribeToVideos - Dummy unsubscribe called');
      };
    }
    
    console.log('🔥 subscribeToVideos - Setting up subcollection subscription for user:', user.uid);
    
    // Use runInInjectionContext to avoid injection context warnings
    return runInInjectionContext(this.injector, () => {
      // Use subcollection path: users/{userId}/videoMemories (as a collection)
      const videoMemoriesCollectionRef = collection(this.firestore, `users/${user.uid}/videoMemories`);
      
      // Create query to order by createdAt descending (newest first)
      const videoQuery = query(
        videoMemoriesCollectionRef,
        orderBy('createdAt', 'desc')
      );
      
      return onSnapshot(videoQuery, (querySnapshot) => {
        console.log('🔥 subscribeToVideos - Query snapshot received:', querySnapshot.size, 'videos');
        
        const videos: any[] = [];
        
        querySnapshot.forEach((docSnap) => {
          const videoData = docSnap.data();
          console.log('🔥 subscribeToVideos - Video document:', docSnap.id, videoData);
          
          videos.push({
            id: docSnap.id,
            downloadURL: videoData['videoUrl'] || videoData['videoURL'], // Use videoUrl (Cloudinary) or videoURL (legacy)
            label: videoData['title'] || undefined, // Use title instead of label
            createdAt: videoData['createdAt'],
            thumbnailUrl: videoData['thumbnailUrl'], // Add thumbnail URL
            duration: videoData['duration'], // Add duration
            cloudinaryPublicId: videoData['cloudinaryPublicId'], // Add Cloudinary public ID
            width: videoData['width'],
            height: videoData['height']
          });
        });
        
        console.log('🔥 subscribeToVideos - Processed videos:', videos.length);
        
        // Videos are already sorted by createdAt desc from the query
        // Immediate callback for robust real-time operation
        onChange(videos);
      }, (error) => {
        console.error('❌ subscribeToVideos - Firebase error:', error);
        // On error, call onChange with empty array to prevent UI issues
        onChange([]);
      });
    });
  }

  /** Force migrate videos from array to subcollection (for immediate fix) */
  async forceMigrateVideosToSubcollection(): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) {
      console.warn('⚠️ forceMigrateVideosToSubcollection - User not authenticated');
      return;
    }

    try {
      console.log('🔄 FORCE MIGRATION: Moving videos from array to subcollection...');
      
      // Get videos from the old array structure
      const oldDocRef = doc(this.firestore, `users/${user.uid}/userFlashcards/videoMemories`);
      const oldDocSnap = await getDoc(oldDocRef);
      
      if (!oldDocSnap.exists()) {
        console.log('✅ No old video structure found - migration not needed');
        return;
      }
      
      const oldData = oldDocSnap.data() as any;
      const oldVideos = oldData['videos'] || [];
      
      if (oldVideos.length === 0) {
        console.log('✅ No videos in old structure - migration not needed');
        return;
      }
      
      console.log(`🔄 Found ${oldVideos.length} videos to migrate`);
      
      // Migrate each video to the subcollection
      const batch = writeBatch(this.firestore);
      let migratedCount = 0;
      
      for (const video of oldVideos) {
        try {
          // Create document in subcollection with the same ID
          const videoDocRef = doc(this.firestore, `users/${user.uid}/videoMemories`, video.id);
          batch.set(videoDocRef, this.sanitizeForFirestore(video));
          migratedCount++;
          console.log(`🔄 Migrating video: ${video.id}`);
        } catch (error) {
          console.error('❌ Failed to migrate video:', video.id, error);
        }
      }
      
      if (migratedCount > 0) {
        await batch.commit();
        console.log(`✅ Successfully migrated ${migratedCount} videos to subcollection`);
        
        // Delete the old document after successful migration
        await deleteDoc(oldDocRef);
        console.log('✅ Old video structure removed');
      } else {
        console.log('⚠️ No videos were migrated');
      }
      
    } catch (error) {
      console.error('❌ Force migration failed:', error);
    }
  }
  async migrateVideosToSubcollection(): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) {
      console.warn('⚠️ migrateVideosToSubcollection - User not authenticated');
      return;
    }

    try {
      console.log('🔄 Starting video migration to subcollection structure...');
      
      // First, check if we have videos in the old array structure
      const oldDocRef = doc(this.firestore, `users/${user.uid}/userFlashcards/videoMemories`);
      const oldDocSnap = await getDoc(oldDocRef);
      
      if (!oldDocSnap.exists()) {
        console.log('✅ No old video structure found - migration not needed');
        return;
      }
      
      const oldData = oldDocSnap.data() as any;
      const oldVideos = oldData['videos'] || [];
      
      if (oldVideos.length === 0) {
        console.log('✅ No videos in old structure - migration not needed');
        return;
      }
      
      console.log(`🔄 Found ${oldVideos.length} videos to migrate`);
      
      // Check if subcollection already has videos
      const newCollectionRef = collection(this.firestore, `users/${user.uid}/videoMemories`);
      const newQuerySnapshot = await getDocs(newCollectionRef);
      
      if (newQuerySnapshot.size > 0) {
        console.log('⚠️ Subcollection already has videos - skipping migration to avoid duplicates');
        return;
      }
      
      // Migrate each video to the subcollection
      const batch = writeBatch(this.firestore);
      let migratedCount = 0;
      
      for (const video of oldVideos) {
        try {
          // Create document in subcollection with the same ID
          const videoDocRef = doc(newCollectionRef, video.id);
          batch.set(videoDocRef, this.sanitizeForFirestore(video));
          migratedCount++;
        } catch (error) {
          console.error('❌ Failed to migrate video:', video.id, error);
        }
      }
      
      if (migratedCount > 0) {
        await batch.commit();
        console.log(`✅ Successfully migrated ${migratedCount} videos to subcollection`);
        
        // Optionally, you can delete the old document after successful migration
        // await deleteDoc(oldDocRef);
        // console.log('✅ Old video structure removed');
      } else {
        console.log('⚠️ No videos were migrated');
      }
      
    } catch (error) {
      console.error('❌ Migration failed:', error);
    }
  }

  /** Verify that a video was saved correctly to Firestore */
  async verifyVideoSaved(videoId: string): Promise<boolean> {
    const user = this.getCurrentUser();
    if (!user) return false;

    try {
      console.log('🔍 Verifying video saved:', videoId);
      
      const videoDocRef = doc(this.firestore, `users/${user.uid}/videoMemories`, videoId);
      const docSnap = await getDoc(videoDocRef);
      
      if (docSnap.exists()) {
        console.log('✅ Video found in Firestore:', docSnap.data());
        return true;
      } else {
        console.log('❌ Video not found in Firestore');
        return false;
      }
    } catch (error) {
      console.error('❌ Error verifying video:', error);
      return false;
    }
  }

  async debugGetVideos(): Promise<any[]> {
    const user = this.getCurrentUser();
    console.log('🔍 debugGetVideos - Current user:', user?.uid || 'NO USER');
    
    if (!user) {
      console.error('❌ debugGetVideos - User not authenticated');
      return [];
    }

    try {
      console.log('🔍 debugGetVideos - Fetching videos for user:', user.uid);
      
      // Use runInInjectionContext to avoid injection context warnings
      return await runInInjectionContext(this.injector, async () => {
        // Use subcollection path: users/{userId}/userFlashcards/videoMemories/cards (as a collection)
        const videoMemoriesCollectionRef = collection(this.firestore, `users/${user.uid}/videoMemories`);
        
        // Create query to order by createdAt descending (newest first)
        const videoQuery = query(
          videoMemoriesCollectionRef,
          orderBy('createdAt', 'desc')
        );
        
        const querySnapshot = await getDocs(videoQuery);
        
        console.log('🔍 debugGetVideos - Query snapshot:', {
          size: querySnapshot.size,
          empty: querySnapshot.empty
        });
        
        const processedVideos: any[] = [];
        
        querySnapshot.forEach((docSnap) => {
          const videoData = docSnap.data();
          console.log('🔍 debugGetVideos - Video document:', docSnap.id, videoData);
          
          processedVideos.push({
            id: docSnap.id,
            downloadURL: videoData['videoUrl'] || videoData['videoURL'],
            label: videoData['title'] || undefined,
            createdAt: videoData['createdAt'],
            thumbnailUrl: videoData['thumbnailUrl'],
            duration: videoData['duration'],
            cloudinaryPublicId: videoData['cloudinaryPublicId'],
            width: videoData['width'],
            height: videoData['height']
          });
        });
        
        console.log('🔍 debugGetVideos - Processed videos:', processedVideos);
        return processedVideos;
      });
    } catch (error) {
      console.error('❌ debugGetVideos - Error:', error);
      return [];
    }
  }

  /** Delete a user video from both Firebase Storage and Firestore */
  async deleteUserVideo(videoId: string): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');
    
    const docRef = doc(this.firestore, 'users', user.uid, 'videos', videoId);
    const metaSnap = await getDoc(docRef);
    const meta: any = metaSnap.exists() ? metaSnap.data() : null;
    
    // Delete the video file from Firebase Storage
    if (meta?.storagePath) {
      try { 
        await deleteObject(ref(this.storage, `users/${user.uid}/${meta.storagePath}`)); 
        console.log('✅ Video file deleted from Firebase Storage');
      } catch (error) {
        console.warn('⚠️ Failed to delete video file from Storage:', error);
      }
    }
    
    // Delete the metadata from Firestore
    await deleteDoc(docRef);
    console.log('✅ Video metadata deleted from Firestore');
  }

  // ===== VIDEO MEMORIES inside userFlashcards =====
  /** Save a video memory under users/{uid}/userFlashcards/videoMemories/cards with duplicate prevention */
  async saveVideoMemory(input: { id?: string; title: string; videoURL: string; poster?: string | null }): Promise<string> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const title = (input.title || '').toString().trim();
    const videoURL = (input.videoURL || '').toString().trim();
    if (!title || !videoURL) throw new Error('Title and video URL are required');

    const colRef = collection(this.firestore, 'users', user.uid, 'userFlashcards', 'videoMemories', 'cards');

    // Duplicate check by title OR videoURL (wrapped in injection context)
    const [byTitleSnap, byUrlSnap] = await runInInjectionContext(this.injector, async () => {
      return await Promise.all([
        getDocs(query(colRef, where('titleLower', '==', title.toLowerCase()))),
        getDocs(query(colRef, where('videoURL', '==', videoURL)))
      ]);
    });

    if (!byTitleSnap.empty || !byUrlSnap.empty) {
      throw new Error('Duplicate video memory detected (same title or video URL)');
    }

    const id = input.id || `vm_${Date.now()}_${Math.random().toString(36).slice(2,8)}`;
    const data = this.sanitizeForFirestore({
      id,
      userId: user.uid,
      title,
      titleLower: title.toLowerCase(),
      videoURL,
      poster: input.poster || null,
      createdAt: Date.now(),
      category: 'videoMemories'
    });
    await setDoc(doc(this.firestore, 'users', user.uid, 'userFlashcards', 'videoMemories', 'cards', id), data);
    return id;
  }

  /** Realtime subscribe to video memories */
  subscribeToVideoMemories(onChange: (videos: Array<{ id: string; title: string; videoURL: string; poster?: string; createdAt: number }>) => void): Unsubscribe {
    const uid = this.getCurrentUser()?.uid || localStorage.getItem('userId') || '';
    if (!uid) throw new Error('User not authenticated');
    const qy = query(collection(this.firestore, 'users', uid, 'userFlashcards', 'videoMemories', 'cards'), orderBy('createdAt', 'desc'));
    return onSnapshot(qy, (snap) => {
      const list = snap.docs.map(d => d.data() as any).map(v => ({ id: v.id, title: v.title, videoURL: v.videoURL, poster: v.poster || undefined, createdAt: v.createdAt }));
      onChange(list);
    });
  }

  /** Update a video memory in Firestore */
  async updateVideoMemory(videoId: string, updates: { title?: string; poster?: string }): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const docRef = doc(this.firestore, 'users', user.uid, 'userFlashcards', 'videoMemories', 'cards', videoId);
    
    const updateData: any = {};
    if (updates.title) {
      updateData.title = updates.title;
      updateData.titleLower = updates.title.toLowerCase();
    }
    if (updates.poster !== undefined) {
      updateData.poster = updates.poster;
    }
    
    await updateDoc(docRef, this.sanitizeForFirestore(updateData));
  }

  /** Delete a video memory from Firestore */
  async deleteVideoMemory(videoId: string): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');
    const docRef = doc(this.firestore, 'users', user.uid, 'userFlashcards', 'videoMemories', 'cards', videoId);
    await deleteDoc(docRef);
  }

  // ===== SECURITY CODE LOOKUP =====
  async findUserBySecurityCode(securityCode: string): Promise<{ uid: string; email?: string; name?: string } | null> {
    try {
      // Hardcoded mapping for existing users (temporary solution)
      const hardcodedUsers: { [key: string]: { uid: string; email?: string; name?: string } } = {
        'NW9KA3JN': {
          uid: '98he1yB8w3aeAx8ILWe9eVT56m83',
          email: 'gian@gmail.com',
          name: 'Gian Bernandino'
        }
        // Add more users here as needed
      };

      // Check hardcoded users first
      if (hardcodedUsers[securityCode]) {
        console.log(`Found hardcoded user for security code: ${securityCode}`);
        return hardcodedUsers[securityCode];
      }

      // Try the securityCodes collection (if rules allow public access)
      try {
        const securityCodesRef = collection(this.firestore, 'securityCodes');
        const qy = query(securityCodesRef, where('code', '==', securityCode));
        const snap = await getDocs(qy);
        
        if (!snap.empty) {
          const doc = snap.docs[0];
          const data = doc.data();
          return { 
            uid: data['userId'], 
            email: data['email'], 
            name: data['name'] 
          };
        }
      } catch (securityCodesError) {
        console.log('SecurityCodes collection not accessible, trying users collection...');
      }
      
      // Fallback: try the users collection
      const usersRef = collection(this.firestore, 'users');
      const userQuery = query(usersRef, where('securityCode', '==', securityCode));
      const userSnap = await getDocs(userQuery);
      
      if (!userSnap.empty) {
        const d = userSnap.docs[0];
        const data: any = d.data();
        return { uid: d.id, email: data?.email, name: data?.name };
      }
      
      return null;
    } catch (error) {
      console.error('Security code lookup failed:', error);
      return null;
    }
  }

  // ===== SECURITY CODE COLLECTION MANAGEMENT =====
  async createSecurityCodeEntry(userId: string, securityCode: string, userData: { email?: string; name?: string }): Promise<void> {
    try {
      const securityCodeRef = doc(this.firestore, 'securityCodes', securityCode);
      await setDoc(securityCodeRef, {
        userId: userId,
        code: securityCode,
        email: userData.email || '',
        name: userData.name || '',
        createdAt: new Date()
      });
    } catch (error) {
      console.error('Failed to create security code entry:', error);
    }
  }

  // ===== MANUAL SECURITY CODE SETUP FOR EXISTING USERS =====
  async setupSecurityCodeForExistingUser(userId: string, securityCode: string): Promise<void> {
    try {
      // Get user data from the users collection
      const userRef = doc(this.firestore, 'users', userId);
      const userSnap = await getDoc(userRef);
      
      if (userSnap.exists()) {
        const userData = userSnap.data();
        
        // Create security code entry
        await this.createSecurityCodeEntry(userId, securityCode, {
          email: userData['email'] || '',
          name: userData['name'] || ''
        });
        
        console.log(`✅ Security code entry created for user ${userId} with code ${securityCode}`);
      }
    } catch (error) {
      console.error('Failed to setup security code for existing user:', error);
    }
  }

  async updateSecurityCodeEntry(userId: string, oldCode: string, newCode: string, userData: { email?: string; name?: string }): Promise<void> {
    try {
      // Delete old entry if it exists
      if (oldCode && oldCode !== newCode) {
        const oldRef = doc(this.firestore, 'securityCodes', oldCode);
        await deleteDoc(oldRef);
      }
      
      // Create new entry
      await this.createSecurityCodeEntry(userId, newCode, userData);
    } catch (error) {
      console.error('Failed to update security code entry:', error);
    }
  }

  // ===== CAREGIVER PASSWORD MANAGEMENT (PER ACCOUNT) =====
  async setCaregiverPassword(userId: string, password: string): Promise<void> {
    const userRef = doc(this.firestore, 'users', userId);
    await updateDoc(userRef, { 
      caregiverPassword: password,
      caregiverPasswordSetAt: Date.now()
    });
  }

  async getCaregiverPassword(userId: string): Promise<string | null> {
    const userRef = doc(this.firestore, 'users', userId);
    const userSnap = await getDoc(userRef);
    if (!userSnap.exists()) return null;
    const data = userSnap.data();
    return data?.['caregiverPassword'] || null;
  }

  async removeCaregiverPassword(userId: string): Promise<void> {
    const userRef = doc(this.firestore, 'users', userId);
    await updateDoc(userRef, { 
      caregiverPassword: deleteField(),
      caregiverPasswordSetAt: deleteField()
    });
  }

  async verifyCaregiverPassword(userId: string, password: string): Promise<boolean> {
    const storedPassword = await this.getCaregiverPassword(userId);
    return storedPassword === password;
  }

  // ===== USER DATA MANAGEMENT =====
  async updateUserData(userId: string, data: Partial<UserData>): Promise<void> {
    const userRef = doc(this.firestore, 'users', userId);
    await updateDoc(userRef, data);
  }

  /** Ensure a zeroed progress document exists for a user */
  private async initializeUserProgress(uid: string): Promise<void> {
    const statsRef = doc(this.firestore, 'users', uid, 'userProgress', 'stats');
    const existing = await getDoc(statsRef);
    if (existing.exists()) return;

    const zeroProgress: UserProgress = {
      overallStats: {
        accuracy: 0,
        avgTimePerCard: 0,
        totalCards: 0,
        skippedCards: 0
      },
      categoryStats: [
        { name: 'People',  icon: '👤', accuracy: 0, cardsPlayed: 0, avgTime: 0 },
        { name: 'Places',  icon: '📍', accuracy: 0, cardsPlayed: 0, avgTime: 0 },
        { name: 'Objects', icon: '📦', accuracy: 0, cardsPlayed: 0, avgTime: 0 },
        { name: 'Category Match', icon: '🧩', accuracy: 0, cardsPlayed: 0, avgTime: 0 }
      ],
      categoryMatch: {
        sessions: {},
        totalSessions: 0,
        overallAccuracy: 0
      },
      lastCalculated: new Date().toISOString()
    };

    await setDoc(statsRef, this.sanitizeForFirestore(zeroProgress));
  }

  /** Public helper to initialize progress for current user (used after login) */
  async ensureProgressInitialized(): Promise<void> {
    const user = this.getCurrentUser();
    const storedUserId = localStorage.getItem('userId');
    
    // For security code login, use stored user ID if getCurrentUser returns null
    const userId = user?.uid || storedUserId;
    
    if (!userId) throw new Error('User not authenticated');
    await this.initializeUserProgress(userId);
  }

  /** Update the stats document with calculated statistics */
  async updateUserStats(stats: {
    overallStats: any;
    categoryStats?: any[];
    recentSessions?: any[];
    accuracyOverTime: {
      today: number;
      week: number;
      month: number;
      allTime: number;
    };
  }): Promise<void> {
    try {
      console.log('🔥 Firebase updateUserStats called with:', stats);
      
      const user = this.getCurrentUser();
      if (!user) {
        console.error('❌ User not authenticated');
        throw new Error('User not authenticated');
      }

      console.log('🔥 User authenticated:', user.uid);

      const statsRef = doc(this.firestore, 'users', user.uid, 'userProgress', 'stats');
      
      const updatedStats: UserProgress = {
        overallStats: stats.overallStats,
        categoryStats: stats.categoryStats || [],
        categoryMatch: {
          sessions: {},
          totalSessions: 0,
          overallAccuracy: 0
        },
        lastCalculated: new Date().toISOString(),
        // Add new fields for comprehensive stats
        accuracyOverTime: stats.accuracyOverTime,
        recentSessions: stats.recentSessions?.slice(0, 10) || [], // Keep last 10 sessions
        totalSessions: stats.recentSessions?.length || 0
      };

      console.log('🔥 Prepared stats document:', updatedStats);

      const sanitizedStats = this.sanitizeForFirestore(updatedStats);
      console.log('🔥 Sanitized stats document:', sanitizedStats);

      await setDoc(statsRef, sanitizedStats);
      console.log('📊 Updated user stats in Firebase successfully');
    } catch (error) {
      console.error('❌ Failed to update user stats:', error);
      throw error;
    }
  }

  /** Offline-first support: Get cached data when Firebase is unavailable */
  getCachedData<T>(key: string, fallback: T): T {
    try {
      const uid = this.getCurrentUser()?.uid || localStorage.getItem('userId') || 'anon';
      const cachedKey = `${key}_${uid}`;
      const cached = localStorage.getItem(cachedKey);
      return cached ? JSON.parse(cached) : fallback;
    } catch (e) {
      console.warn(`Failed to get cached data for ${key}:`, e);
      return fallback;
    }
  }

  /** Offline-first support: Cache data locally */
  cacheData<T>(key: string, data: T): void {
    try {
      const uid = this.getCurrentUser()?.uid || localStorage.getItem('userId') || 'anon';
      const cacheKey = `${key}_${uid}`;
      localStorage.setItem(cacheKey, JSON.stringify(data));
    } catch (e) {
      console.warn(`Failed to cache data for ${key}:`, e);
    }
  }

  // ===== CATEGORY MATCH PROGRESS TRACKING =====

  /**
   * Save a Category Match session with automatic accuracy calculation
   */
  async saveCategoryMatchSession(correct: number, total: number): Promise<string> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    if (total <= 0) throw new Error('Total answers must be greater than 0');
    if (correct < 0 || correct > total) throw new Error('Correct answers must be between 0 and total');

    const accuracy = total > 0 ? correct / total : 0;
    const sessionId = `cm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    
    const session: CategoryMatchSession = {
      id: sessionId,
      timestamp: new Date().toISOString(),
      correct,
      total,
      accuracy
    };

    // Get current progress
    const currentProgress = await this.getUserProgress();
    if (!currentProgress) throw new Error('User progress not found');

    // Update the sessions object
    const updatedSessions = {
      ...currentProgress.categoryMatch.sessions,
      [sessionId]: session
    };

    // Calculate new overall accuracy
    const allSessions = Object.values(updatedSessions);
    const totalCorrect = allSessions.reduce((sum, s) => sum + s.correct, 0);
    const totalAnswers = allSessions.reduce((sum, s) => sum + s.total, 0);
    const overallAccuracy = totalAnswers > 0 ? totalCorrect / totalAnswers : 0;

    // Update progress with new session
    const updatedProgress: Partial<UserProgress> = {
      categoryMatch: {
        sessions: updatedSessions,
        totalSessions: allSessions.length,
        overallAccuracy
      },
      lastCalculated: new Date().toISOString()
    };

    await this.saveUserProgress(updatedProgress);
    return sessionId;
  }

  /**
   * Get all Category Match sessions for a user
   */
  async getCategoryMatchSessions(userId?: string): Promise<CategoryMatchSession[]> {
    const user = this.getCurrentUser();
    const targetUserId = userId || user?.uid;

    if (!targetUserId) throw new Error('User not authenticated');

    const progress = await this.getUserProgress(targetUserId);
    if (!progress || !progress.categoryMatch) return [];

    return Object.values(progress.categoryMatch.sessions).sort((a, b) => 
      new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
    );
  }

  /**
   * Get Category Match progress summary for a user
   */
  async getCategoryMatchProgress(userId?: string): Promise<{
    totalSessions: number;
    overallAccuracy: number;
    recentSessions: CategoryMatchSession[];
  } | null> {
    const user = this.getCurrentUser();
    const targetUserId = userId || user?.uid;

    if (!targetUserId) throw new Error('User not authenticated');

    const progress = await this.getUserProgress(targetUserId);
    if (!progress || !progress.categoryMatch) return null;

    const sessions = Object.values(progress.categoryMatch.sessions).sort((a, b) => 
      new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
    );

    return {
      totalSessions: progress.categoryMatch.totalSessions,
      overallAccuracy: progress.categoryMatch.overallAccuracy,
      recentSessions: sessions.slice(0, 10) // Last 10 sessions
    };
  }

  /**
   * Delete a specific Category Match session
   */
  async deleteCategoryMatchSession(sessionId: string): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const currentProgress = await this.getUserProgress();
    if (!currentProgress || !currentProgress.categoryMatch) throw new Error('User progress not found');

    // Remove the session
    const updatedSessions = { ...currentProgress.categoryMatch.sessions };
    delete updatedSessions[sessionId];

    // Recalculate overall accuracy
    const allSessions = Object.values(updatedSessions);
    const totalCorrect = allSessions.reduce((sum, s) => sum + s.correct, 0);
    const totalAnswers = allSessions.reduce((sum, s) => sum + s.total, 0);
    const overallAccuracy = totalAnswers > 0 ? totalCorrect / totalAnswers : 0;

    // Update progress
    const updatedProgress: Partial<UserProgress> = {
      categoryMatch: {
        sessions: updatedSessions,
        totalSessions: allSessions.length,
        overallAccuracy
      },
      lastCalculated: new Date().toISOString()
    };

    await this.saveUserProgress(updatedProgress);
  }

  // ===== USER GALLERY MANAGEMENT =====

  /**
   * Create a new custom category for the current user
   */
  async createUserCategory(categoryData: Omit<UserCategory, 'id' | 'userId' | 'createdAt'>): Promise<string> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const categoryId = `cat_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const category: UserCategory = {
      id: categoryId,
      userId: user.uid,
      createdAt: Date.now(),
      ...categoryData
    };

    await setDoc(doc(this.firestore, 'userCategories', categoryId), category);
    return categoryId;
  }

  /**
   * Get all categories for the current user
   */
  async getUserCategories(userId?: string): Promise<UserCategory[]> {
    const user = this.getCurrentUser();
    const targetUserId = userId || user?.uid;

    if (!targetUserId) throw new Error('User not authenticated');

    const q = query(
      collection(this.firestore, 'userCategories'),
      where('userId', '==', targetUserId),
      orderBy('createdAt', 'desc')
    );

    const querySnapshot = await getDocs(q);
    return querySnapshot.docs.map(doc => doc.data() as UserCategory);
  }

  /**
   * Update a user category
   */
  async updateUserCategory(categoryId: string, updates: Partial<Omit<UserCategory, 'id' | 'userId' | 'createdAt'>>): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    // Verify ownership
    const categoryDoc = await getDoc(doc(this.firestore, 'userCategories', categoryId));
    const categoryData = categoryDoc.data() as UserCategory;
    if (!categoryDoc.exists() || categoryData?.userId !== user.uid) {
      throw new Error('Category not found or access denied');
    }

    await updateDoc(doc(this.firestore, 'userCategories', categoryId), updates);
  }

  /**
   * Delete a user category and all its cards
   */
  async deleteUserCategory(categoryId: string): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    // Verify ownership
    const categoryDoc = await getDoc(doc(this.firestore, 'userCategories', categoryId));
    const categoryData = categoryDoc.data() as UserCategory;
    if (!categoryDoc.exists() || categoryData?.userId !== user.uid) {
      throw new Error('Category not found or access denied');
    }

    // Delete all cards in this category
    const cardsQuery = query(
      collection(this.firestore, 'userCards'),
      where('categoryId', '==', categoryId),
      where('userId', '==', user.uid)
    );

    const cardsSnapshot = await getDocs(cardsQuery);
    const batch = writeBatch(this.firestore);

    cardsSnapshot.docs.forEach(doc => {
      batch.delete(doc.ref);
    });

    // Delete the category
    batch.delete(doc(this.firestore, 'userCategories', categoryId));

    await batch.commit();
  }

  // ===== USER CARD MANAGEMENT =====

  /**
   * Add a new card to a user's category
   */
  async createUserCard(cardData: Omit<UserCard, 'id' | 'userId' | 'createdAt'>): Promise<string> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    // Verify category ownership
    const categoryDoc = await getDoc(doc(this.firestore, 'userCategories', cardData.categoryId));
    const categoryData = categoryDoc.data() as UserCategory;
    if (!categoryDoc.exists() || categoryData?.userId !== user.uid) {
      throw new Error('Category not found or access denied');
    }

    const cardId = `card_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const card: UserCard = {
      id: cardId,
      userId: user.uid,
      createdAt: Date.now(),
      ...cardData
    };

    await setDoc(doc(this.firestore, 'userCards', cardId), card);
    return cardId;
  }

  /**
   * Get all cards for a specific category
   */
  async getUserCards(categoryId: string, userId?: string): Promise<UserCard[]> {
    const user = this.getCurrentUser();
    const targetUserId = userId || user?.uid;

    if (!targetUserId) throw new Error('User not authenticated');

    const q = query(
      collection(this.firestore, 'userCards'),
      where('categoryId', '==', categoryId),
      where('userId', '==', targetUserId),
      orderBy('createdAt', 'desc')
    );

    const querySnapshot = await getDocs(q);
    return querySnapshot.docs.map(doc => doc.data() as UserCard);
  }

  /**
   * Get all cards for a user across all categories
   */
  async getAllUserCards(userId?: string): Promise<UserCard[]> {
    const user = this.getCurrentUser();
    const targetUserId = userId || user?.uid;

    if (!targetUserId) throw new Error('User not authenticated');

    const q = query(
      collection(this.firestore, 'userCards'),
      where('userId', '==', targetUserId),
      orderBy('createdAt', 'desc'),
      limit(500) // Reasonable limit
    );

    const querySnapshot = await getDocs(q);
    return querySnapshot.docs.map(doc => doc.data() as UserCard);
  }

  /**
   * Update a user card
   */
  async updateUserCard(cardId: string, updates: Partial<Omit<UserCard, 'id' | 'userId' | 'createdAt'>>): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    // Verify ownership
    const cardDoc = await getDoc(doc(this.firestore, 'userCards', cardId));
    const cardData = cardDoc.data() as UserCard;
    if (!cardDoc.exists() || cardData?.userId !== user.uid) {
      throw new Error('Card not found or access denied');
    }

    await updateDoc(doc(this.firestore, 'userCards', cardId), updates);
  }

  /**
   * Delete a user card
   */
  async deleteUserCard(cardId: string): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    // Verify ownership
    const cardDoc = await getDoc(doc(this.firestore, 'userCards', cardId));
    const cardData = cardDoc.data() as UserCard;
    if (!cardDoc.exists() || cardData?.userId !== user.uid) {
      throw new Error('Card not found or access denied');
    }

    await deleteDoc(doc(this.firestore, 'userCards', cardId));
  }

  // ===== FILE UPLOAD MANAGEMENT =====

  /**
   * Upload a file (image/audio) to Firebase Storage
   */
  async uploadFile(file: Blob, path: string): Promise<string> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const storageRef = ref(this.storage, `users/${user.uid}/${path}`);
    const snapshot = await uploadBytes(storageRef, file);
    return await getDownloadURL(snapshot.ref);
  }

  /**
   * Delete a file from Firebase Storage
   */
  async deleteFile(path: string): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const storageRef = ref(this.storage, `users/${user.uid}/${path}`);
    await deleteObject(storageRef);
  }

  // ===== DATA MIGRATION HELPERS =====

  /**
   * Migrate local storage data to Firebase for the current user
   */
  async migrateLocalDataToFirebase(): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    console.log('🔄 Starting data migration to Firebase...');

    // Migrate custom categories
    const userSpecificKey = `alala_custom_categories_v1_${user.uid}`;
    const localCategories = localStorage.getItem(userSpecificKey);
    if (localCategories) {
      const categories = JSON.parse(localCategories);
      for (const category of categories) {
        try {
          await this.createUserCategory({
            name: category.name,
            description: category.description,
            emoji: category.emoji
          });
          console.log(`✅ Migrated category: ${category.name}`);
        } catch (error) {
          console.error(`❌ Failed to migrate category ${category.name}:`, error);
        }
      }
    }

    // Migrate game sessions
    const localSessions = localStorage.getItem('gameSessions');
    if (localSessions) {
      const sessions = JSON.parse(localSessions);
      for (const session of sessions) {
        try {
          await this.saveGameSession(session);
          console.log(`✅ Migrated game session from ${session.timestamp}`);
        } catch (error) {
          console.error(`❌ Failed to migrate game session:`, error);
        }
      }
    }

    console.log('✅ Data migration completed');
  }

  /**
   * Clear all user data (for account deletion)
   */
  async clearAllUserData(): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    const batch = writeBatch(this.firestore);

    // Delete all user categories
    const categoriesQuery = query(
      collection(this.firestore, 'userCategories'),
      where('userId', '==', user.uid)
    );
    const categoriesSnapshot = await getDocs(categoriesQuery);
    categoriesSnapshot.docs.forEach(doc => batch.delete(doc.ref));

    // Delete all user cards
    const cardsQuery = query(
      collection(this.firestore, 'userCards'),
      where('userId', '==', user.uid)
    );
    const cardsSnapshot = await getDocs(cardsQuery);
    cardsSnapshot.docs.forEach(doc => batch.delete(doc.ref));

    // Delete activities and progress under users/{uid}/activities
    const acts = await getDocs(collection(this.firestore, 'users', user.uid, 'activities'));
    for (const a of acts.docs) {
      const prog = await getDocs(collection(this.firestore, 'users', user.uid, 'activities', a.id, 'progress'));
      prog.docs.forEach(p => batch.delete(p.ref));
      batch.delete(a.ref);
    }

    // Delete videos metadata under users/{uid}/videos
    const vids = await getDocs(collection(this.firestore, 'users', user.uid, 'videos'));
    vids.docs.forEach(v => batch.delete(v.ref));

    // Delete structured flashcards under users/{uid}/userFlashcards/*/cards
    const buckets = ['people','places','objects','custom-category','photo-memories','videoMemories'];
    for (const b of buckets) {
      const cards = await getDocs(collection(this.firestore, 'users', user.uid, 'userFlashcards', b, 'cards'));
      cards.docs.forEach(c => batch.delete(c.ref));
    }

    // Delete user progress (includes Category Match sessions)
    batch.delete(doc(this.firestore, 'users', user.uid, 'userProgress', 'stats'));

    // Delete user profile
    batch.delete(doc(this.firestore, 'users', user.uid));

    await batch.commit();
  }

  // ===== TRUSTED CONTACTS MANAGEMENT =====

  /**
   * Add a trusted contact relationship
   */
  async addTrustedContact(patientUserId: string, caregiverUserId: string, contactInfo: any): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    // Only the patient or caregiver can create this relationship
    if (user.uid !== patientUserId && user.uid !== caregiverUserId) {
      throw new Error('Access denied');
    }

    const contactId = `${caregiverUserId}_${patientUserId}`;
    const trustedContact = {
      id: contactId,
      patientUserId,
      caregiverUserId,
      ...contactInfo,
      createdAt: new Date().toISOString(),
      createdBy: user.uid
    };

    await setDoc(doc(this.firestore, 'trustedContacts', contactId), trustedContact);
  }

  /**
   * Get trusted contacts for a user (both as patient and caregiver)
   */
  async getTrustedContacts(): Promise<any[]> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    // Get contacts where user is the patient
    const asPatientQuery = query(
      collection(this.firestore, 'trustedContacts'),
      where('patientUserId', '==', user.uid)
    );

    // Get contacts where user is the caregiver
    const asCaregiverQuery = query(
      collection(this.firestore, 'trustedContacts'),
      where('caregiverUserId', '==', user.uid)
    );

    const [patientSnapshot, caregiverSnapshot] = await Promise.all([
      getDocs(asPatientQuery),
      getDocs(asCaregiverQuery)
    ]);

    const contacts = [
      ...patientSnapshot.docs.map(doc => ({ ...doc.data(), role: 'patient' })),
      ...caregiverSnapshot.docs.map(doc => ({ ...doc.data(), role: 'caregiver' }))
    ];

    return contacts;
  }

  /**
   * Remove a trusted contact relationship
   */
  async removeTrustedContact(contactId: string): Promise<void> {
    const user = this.getCurrentUser();
    if (!user) throw new Error('User not authenticated');

    // Verify the user is part of this relationship
    const contactDoc = await getDoc(doc(this.firestore, 'trustedContacts', contactId));
    if (!contactDoc.exists()) {
      throw new Error('Contact relationship not found');
    }

    const contactData = contactDoc.data() as TrustedContact;
    if (contactData?.patientUserId !== user.uid && contactData?.caregiverUserId !== user.uid) {
      throw new Error('Access denied');
    }

    await deleteDoc(doc(this.firestore, 'trustedContacts', contactId));
  }

  /**
   * Verify if a user can access another user's data (trusted contact check)
   */
  async canAccessUserData(targetUserId: string): Promise<boolean> {
    const user = this.getCurrentUser();
    if (!user) return false;

    // Users can always access their own data
    if (user.uid === targetUserId) return true;

    // Check if there's a trusted contact relationship
    const contactId = `${user.uid}_${targetUserId}`;
    const contactDoc = await getDoc(doc(this.firestore, 'trustedContacts', contactId));

    return contactDoc.exists();
  }
}