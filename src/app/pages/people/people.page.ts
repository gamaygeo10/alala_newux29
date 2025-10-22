import { Component, OnInit, OnDestroy, ChangeDetectorRef, NgZone } from '@angular/core';
import { Router } from '@angular/router';
import { AlertController } from '@ionic/angular';
import { FirebaseService } from '../../services/firebase.service';
import { Location } from '@angular/common';
import type { Unsubscribe } from '@firebase/firestore';

interface PeopleCard {
  id?: string;
  label?: string;
  image?: string;
  audio?: string;
  duration?: number; // seconds, optional (saved from add page)
}

@Component({
  selector: 'app-people',
  templateUrl: './people.page.html',
  styleUrls: ['./people.page.scss'],
  standalone: false
})
export class PeoplePage implements OnInit, OnDestroy {
  peopleCards: PeopleCard[] = [];
  currentCard: PeopleCard | null = null;
  currentIndex = 0;

  isPatientMode = false;

  currentAudio: HTMLAudioElement | null = null;
  isPlaying = false;

  currentTime = 0;
  duration = 0; // seconds
  private rafId: number | null = null;

  // Skip tracking
  skipCount = 0;
  skippedCardIds: string[] = [];

  // Image modal
  isImageModalOpen = false;

  // Audio context management
  private audioContext: AudioContext | null = null;

  private modeListener = (e: any) => {
    this.isPatientMode = !!e?.detail;
  };

  private flashcardsUnsub?: Unsubscribe;
  
  // Debounce mechanism to prevent excessive calls
  private refreshTimeout: any = null;

  constructor(
    private router: Router, 
    private alertCtrl: AlertController, 
    private firebaseService: FirebaseService,
    private cdr: ChangeDetectorRef,
    private ngZone: NgZone,
    private location: Location
  ) {}

  ngOnInit() {
    this.loadPatientMode();
    this.peopleCards = this.getCards();
    if (this.peopleCards.length > 0) this.setCard(0);

    // Cross-device realtime: subscribe to user's flashcards and filter People
    this.attachFlashcardsSubscription();

    // React to Patient Mode changes from Home
    window.addEventListener('patientMode-changed', this.modeListener);
    
    // Listen for user login events to refresh data
    window.addEventListener('user-logged-in', (e: any) => {
      console.log('People page: User logged in event received', e.detail);
      this.peopleCards = this.getCards();
      if (this.peopleCards.length > 0) this.setCard(0);
      this.attachFlashcardsSubscription();
    });

    // Listen for flashcard updates from add-flashcard page
    window.addEventListener('flashcard-added', (e: any) => {
      console.log('👥 People page: Flashcard added event received', e.detail);
      if (e.detail?.category === 'people') {
        console.log('👥 People page: People flashcard added, reloading from local storage...');
        // Load from local storage immediately (like Photo Memories does)
        this.reloadFromLocalStorage();
        // Don't call refreshData() here to avoid infinite loops
      }
    });
    
    window.addEventListener('flashcard-updated', (e: any) => {
      console.log('👥 People page: Flashcard updated event received', e.detail);
      if (e.detail?.category === 'people') {
        console.log('👥 People page: People flashcard updated, reloading from local storage...');
        // Load from local storage immediately
        this.reloadFromLocalStorage();
        // Don't call refreshData() here to avoid infinite loops
      }
    });
  }

  // Refresh when returning from Add page
  async ionViewWillEnter() {
    console.log('👥 People page: ionViewWillEnter called');
    
    // Always try to load from local storage first (like Photo Memories does)
    this.peopleCards = this.getCards();
    console.log('👥 People page: Cards from local storage:', this.peopleCards.length);
    
    if (this.peopleCards.length === 0) {
      this.currentCard = null;
      this.stopAudio();
      // Only try Firebase if no local data exists
      console.log('👥 People page: No cards in local storage, trying Firebase...');
      await this.loadFlashcardsDirectly();
    } else if (!this.currentCard) {
      this.setCard(0);
    } else {
      // Ensure index still valid
      const idx = Math.min(this.currentIndex, this.peopleCards.length - 1);
      this.setCard(idx);
    }
    
    // Only re-establish Firebase subscription if not already active
    if (!this.flashcardsUnsub) {
      this.attachFlashcardsSubscription();
    }
    
    console.log('👥 People page: ionViewWillEnter completed, cards:', this.peopleCards.length);
  }

  ngOnDestroy() {
    window.removeEventListener('patientMode-changed', this.modeListener);
    try { this.flashcardsUnsub?.(); } catch {}
    this.stopAudio();
    this.persistSessionHistory();
    
    // Clean up timeout
    if (this.refreshTimeout) {
      clearTimeout(this.refreshTimeout);
    }
  }

  // ===== Patient mode =====
  private loadPatientMode() {
    try {
      this.isPatientMode = localStorage.getItem('patientMode') === 'true';
    } catch { this.isPatientMode = false; }
  }

  // ===== Data IO =====
  private storageKey(): string {
    const user = this.firebaseService.getCurrentUser();
    const uid = user ? user.uid : 'anon';
    return `peopleCards_${uid}`;
  }
  private getCards(): PeopleCard[] {
    try { return JSON.parse(localStorage.getItem(this.storageKey()) || '[]'); }
    catch { return []; }
  }
  private saveCards(cards: PeopleCard[]) {
    localStorage.setItem(this.storageKey(), JSON.stringify(cards));
  }

  private attachFlashcardsSubscription() {
    try {
      this.flashcardsUnsub?.();
      
      // Debug: Check user authentication
      const user = this.firebaseService.getCurrentUser();
      console.log('👥 People page: Current user:', user?.uid || 'NO USER');
      
      if (!user) {
        console.warn('👥 People page: No authenticated user, cannot load flashcards');
        return;
      }
      
      // Use structured game flashcards subscription (merges structured + flat paths)
      this.flashcardsUnsub = this.firebaseService.subscribeToGameFlashcards((all: any[]) => {
        console.log('👥 People page: Received flashcards from Firebase:', all?.length || 0, 'total');
        
        // Filter for builtin People category
        const people = (all || []).filter((c: any) => (c?.category || '').toLowerCase() === 'people');
        console.log('👥 People page: Filtered people cards:', people.length);
        
        // Map to local shape and de-duplicate by label+image
        const seen = new Set<string>();
        const mapped = people
          .map((c: any) => ({
            id: c.id,
            label: c.label,
            image: c.src || c.image,
            audio: c.audio || undefined,
            duration: Number(c.duration || 0)
          }))
          .filter((c: any) => {
            const key = `${(c.label||'').toLowerCase()}::${c.image||''}`;
            if (seen.has(key)) return false; seen.add(key); return true;
          });
        
        console.log('👥 People page: Final mapped cards:', mapped.length);
        
        // Newest first (createdAt sorting is already applied upstream, but enforce here)
        // Update local storage for offline support
        this.saveCards(mapped);
        
        this.peopleCards = mapped;
        if (this.peopleCards.length > 0 && !this.currentCard) this.setCard(0);
        
        console.log(`👥 People page: Loaded ${mapped.length} people flashcards from Firebase`);
      });
    } catch (e) {
      console.error('Failed to attach flashcards subscription:', e);
    }
  }

  // legacy handler removed; Firebase subscription is the single source now

  // ===== Card navigation =====
  setCard(index: number) {
    if (this.peopleCards.length === 0) {
      this.currentCard = null;
      this.stopAudio();
      return;
    }
    this.currentIndex = (index + this.peopleCards.length) % this.peopleCards.length;
    this.currentCard = this.peopleCards[this.currentIndex];

    const storedDur = Number(this.currentCard?.duration ?? 0);
    this.buildPlayer(this.currentCard?.audio, storedDur);
  }
  nextCard() { this.setCard(this.currentIndex + 1); }
  prevCard() { this.setCard(this.currentIndex - 1); }

  // ===== Skip (recorded) =====
  skipCurrent() {
    if (!this.currentCard) return;
    this.skipCount++;
    if (this.currentCard.id) this.skippedCardIds.push(this.currentCard.id);
    this.nextCard();
  }

  // ===== Audio Validation =====
  private isValidAudioSource(src: string): boolean {
    if (!src) return false;

    // Check if it's a data URL
    if (src.startsWith('data:audio/')) return true;

    // Check if it's a blob URL
    if (src.startsWith('blob:')) return true;

    // Check if it's an http/https URL
    if (src.startsWith('http://') || src.startsWith('https://')) return true;

    // Check if it's a file:// URL (local device path)
    if (src.startsWith('file://')) return true;

    // Check if it's a capacitor file URL
    if (src.includes('capacitor://')) return true;

    console.warn('Unknown audio source format:', src?.substring(0, 50));
    return false;
  }

  // ===== Audio =====
  private buildPlayer(src?: string, storedDuration?: number) {
    this.stopAudio();

    if (!src) {
      this.duration = 0;
      return;
    }

    // Validate audio source
    if (!this.isValidAudioSource(src)) {
      console.warn('Invalid audio source:', src?.substring(0, 50));
      this.duration = 0;
      return;
    }

    console.log('🎵 People page - Building audio player with source:', src.substring(0, 50), 'Length:', src.length);

    // Create audio element with optimized settings to prevent echo
    this.currentAudio = new Audio();
    this.currentAudio.src = src;
    this.currentAudio.preload = 'metadata';
    this.currentAudio.crossOrigin = 'anonymous'; // Prevent CORS issues
    this.currentAudio.volume = 1.0; // Full volume
    
    // Initialize audio context to prevent echo
    if ('webkitAudioContext' in window || 'AudioContext' in window) {
      try {
        const AudioContext = window.AudioContext || (window as any).webkitAudioContext;
        this.audioContext = new AudioContext();
        if (this.audioContext.state === 'suspended') {
          this.audioContext.resume();
        }
        console.log('🎵 Audio context initialized:', this.audioContext.state);
      } catch (e) {
        console.warn('Could not initialize audio context:', e);
      }
    }
    
    this.isPlaying = false;
    this.currentTime = 0;

    // Prefer saved duration
    if (storedDuration && isFinite(storedDuration) && storedDuration > 0) {
      this.duration = storedDuration;
    } else {
      this.duration = 0;
    }

    // Fallback to metadata duration
    this.currentAudio.addEventListener('loadedmetadata', () => {
      const metaDur = Number(this.currentAudio?.duration || 0);
      if ((!this.duration || this.duration <= 0) && isFinite(metaDur) && metaDur > 0) {
        this.duration = metaDur;
      }
    });

    // Handle audio errors
    this.currentAudio.addEventListener('error', (e) => {
      console.error('Audio load error:', e);
      this.isPlaying = false;
      this.stopRaf();
    });

    this.currentAudio.addEventListener('timeupdate', () => {
      // Round to 2 decimal places to avoid micro-updates causing change detection errors
      const newTime = Math.round((this.currentAudio?.currentTime || 0) * 100) / 100;
      if (Math.abs(newTime - this.currentTime) >= 0.1) {
        this.currentTime = newTime;
        this.cdr.markForCheck();
      }
    });

    this.currentAudio.addEventListener('ended', () => {
      this.isPlaying = false;
      this.stopRaf();
    });
  }

  toggleAudio() {
    if (!this.currentAudio) return;
    if (this.isPlaying) {
      this.currentAudio.pause();
      this.isPlaying = false;
      this.stopRaf();
    } else {
      this.currentAudio.play()
        .then(() => {
          this.isPlaying = true;
          this.startRaf();
        })
        .catch(err => {
          console.error('Audio play failed:', err);
          this.isPlaying = false;
          this.stopRaf();
        });
    }
  }

  private startRaf() {
    // Disabled requestAnimationFrame to avoid ExpressionChangedAfterItHasBeenCheckedError
    // The timeupdate event will handle currentTime updates
  }
  private stopRaf() {
    // No longer needed since we're not using requestAnimationFrame
  }

  stopAudio() {
    this.stopRaf();
    if (this.currentAudio) {
      try { 
        this.currentAudio.pause(); 
        this.currentAudio.currentTime = 0;
        this.currentAudio.removeAttribute('src');
        this.currentAudio.load(); // Reset audio element
      } catch {}
      this.currentAudio = null;
    }
    
    // Clean up audio context to prevent echo
    if (this.audioContext) {
      try {
        this.audioContext.close();
        this.audioContext = null;
        console.log('🎵 Audio context closed');
      } catch (e) {
        console.warn('Could not close audio context:', e);
      }
    }
    
    this.isPlaying = false;
    this.currentTime = 0;
  }

  seekAudio(event: any) {
    if (!this.currentAudio) return;
    const t = Number(event.detail.value ?? 0);
    if (isFinite(t)) {
      this.currentAudio.currentTime = t;
      this.currentTime = Math.round(t * 100) / 100;
      this.cdr.markForCheck();
    }
  }

  formatTime(time: number): string {
    if (!isFinite(time) || isNaN(time) || time < 0) return '0:00';
    const total = Math.floor(time + 0.5);
    const min = Math.floor(total / 60);
    const sec = total % 60;
    return `${min}:${sec < 10 ? '0' : ''}${sec}`;
  }

  // ===== Add / Delete =====
  // Navigate instead of modal

  async deleteCurrentCard() {
  if (!this.currentCard) return;

  const alert = await this.alertCtrl.create({
    header: 'Delete Person',
    message: `Remove “${this.currentCard.label || 'this person'}”?`,
    buttons: [
      { text: 'Cancel', role: 'cancel' },
      {
        text: 'Delete',
        role: 'destructive',
        handler: async () => {
          try {
            // Delete from Firebase using the card ID and category
            if (this.currentCard?.id) {
              await this.firebaseService.deleteFlashcard(this.currentCard.id, 'people');
            }

            // Update local state
            const idx = this.currentIndex;
            const list = this.getCards();
            list.splice(idx, 1);
            this.saveCards(list);
            this.peopleCards = list;

            if (this.peopleCards.length > 0) {
              this.setCard(Math.min(idx, this.peopleCards.length - 1));
            } else {
              this.currentCard = null;
              this.stopAudio();
            }

            // Show success confirmation
            const successAlert = await this.alertCtrl.create({
              header: 'Success!',
              message: 'Person deleted successfully!',
              buttons: ['OK']
            });
            await successAlert.present();
          } catch (err) {
            console.error('Failed to delete card:', err);
            const errorAlert = await this.alertCtrl.create({
              header: 'Error',
              message: 'Failed to delete person. Please try again.',
              buttons: ['OK']
            });
            await errorAlert.present();
          }
        }
      }
    ]
  });

  await alert.present();
  }

  async editCurrentCard() {
    if (!this.currentCard) return;

    // Navigate to add-flashcard page with edit mode
    this.router.navigate(['/add-flashcard'], {
      queryParams: {
        defaultCategory: 'people',
        editCardId: this.currentCard.id,
        editLabel: this.currentCard.label
      }
    });
  }

  // ===== Persist session stats =====
  private persistSessionHistory() {
    try {
      const key = 'peopleViewHistory';
      const history: any[] = JSON.parse(localStorage.getItem(key) || '[]');
      history.push({
        endedAt: new Date().toISOString(),
        totalCards: this.peopleCards.length,
        skipCount: this.skipCount,
        skippedCardIds: this.skippedCardIds
      });
      localStorage.setItem(key, JSON.stringify(history));
    } catch {}
  }

  goBack() {
    this.router.navigate(['/memory-categories']);
  }

  // Image modal methods
  openImageModal() {
    if (this.currentCard?.image) {
      this.isImageModalOpen = true;
    }
  }

  closeImageModal() {
    this.isImageModalOpen = false;
  }

  // Debug method to check Firebase data
  async debugFirebase() {
    console.log('🐛 DEBUG: Starting Firebase debug...');
    
    const user = this.firebaseService.getCurrentUser();
    console.log('🐛 DEBUG: Current user:', user?.uid || 'NO USER');
    
    if (!user) {
      console.log('🐛 DEBUG: No user found');
      return;
    }
    
    try {
      // Check local storage
      const localCards = this.getCards();
      console.log('🐛 DEBUG: Local storage cards:', localCards.length);
      
      // Check Firebase directly
      const allCards = await this.firebaseService.getGameFlashcardsOnce();
      console.log('🐛 DEBUG: All Firebase cards:', allCards.length);
      
      const peopleCards = allCards.filter(card => card.category.toLowerCase() === 'people');
      console.log('🐛 DEBUG: People cards from Firebase:', peopleCards.length);
      
      // Show detailed info
      console.log('🐛 DEBUG: People cards details:', peopleCards);
      
      // Force refresh
      await this.refreshData();
      
    } catch (error) {
      console.error('🐛 DEBUG: Error during debug:', error);
    }
  }

  // Manual refresh method with debouncing
  async refreshData() {
    // Clear any existing timeout
    if (this.refreshTimeout) {
      clearTimeout(this.refreshTimeout);
    }
    
    // Debounce the refresh to prevent excessive calls
    this.refreshTimeout = setTimeout(async () => {
      console.log('👥 People page: Manual refresh triggered (debounced)');
      
      // First try direct loading from Firebase
      await this.loadFlashcardsDirectly();
      
      // If still no cards, try local storage
      if (this.peopleCards.length === 0) {
        console.log('👥 People page: No cards from Firebase, trying local storage...');
        this.peopleCards = this.getCards();
        if (this.peopleCards.length > 0) {
          this.setCard(0);
          console.log('👥 People page: Loaded cards from local storage:', this.peopleCards.length);
        } else {
          this.currentCard = null;
          this.stopAudio();
          console.log('👥 People page: No cards found anywhere');
        }
      }
      
      // Re-establish subscription
      this.attachFlashcardsSubscription();
      
      // Force UI update
      this.cdr.detectChanges();
      
      console.log('👥 People page: Refresh completed, total cards:', this.peopleCards.length);
    }, 300); // 300ms debounce
  }

  // Force reload from local storage (like Photo Memories does)
  reloadFromLocalStorage() {
    console.log('👥 People page: Force reloading from local storage...');
    const previousCount = this.peopleCards.length;
    this.peopleCards = this.getCards();
    console.log('👥 People page: Reloaded cards from local storage:', this.peopleCards.length);
    
    // Only update UI if data actually changed
    if (previousCount !== this.peopleCards.length) {
      if (this.peopleCards.length > 0 && !this.currentCard) {
        this.setCard(0);
      } else if (this.peopleCards.length === 0) {
        this.currentCard = null;
        this.stopAudio();
      }
      
      // Force UI update only when data changes
      this.cdr.detectChanges();
    }
  }

  // Direct Firebase loading as fallback
  async loadFlashcardsDirectly() {
    try {
      const user = this.firebaseService.getCurrentUser();
      if (!user) {
        console.warn('👥 People page: No user for direct loading');
        return;
      }

      console.log('👥 People page: Loading flashcards directly from Firebase');
      
      // Use the Firebase service method instead of direct imports
      const allCards = await this.firebaseService.getGameFlashcardsOnce();
      console.log('👥 People page: All cards from Firebase:', allCards.length);
      
      // Filter for people cards
      const peopleCards = allCards.filter(card => card.category.toLowerCase() === 'people');
      console.log('👥 People page: People cards from Firebase:', peopleCards.length);
      
      if (peopleCards.length > 0) {
        const mappedCards = peopleCards.map(card => ({
          id: card.id,
          label: card.label,
          image: card.image,
          audio: card.audio,
          duration: card.duration || 0
        }));
        
        console.log('👥 People page: Mapped cards:', mappedCards.length);
        this.peopleCards = mappedCards;
        this.saveCards(mappedCards);
        if (!this.currentCard) this.setCard(0);
      } else {
        console.log('👥 People page: No people cards found in Firebase');
      }
    } catch (error) {
      console.error('👥 People page: Direct loading failed:', error);
    }
  }
}

/* Simple ID helper (kept in case you reuse) */
function cryptoRandomId() {
  if ('randomUUID' in crypto) return (crypto as any).randomUUID();
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}