import { Component, OnDestroy, OnInit, ChangeDetectorRef, NgZone } from '@angular/core';
import { AlertController, ToastController } from '@ionic/angular';
import { FirebaseService } from '../../services/firebase.service';
import { Location } from '@angular/common';
import type { Unsubscribe } from '@firebase/firestore';

// Built-in categories remain
type BuiltinCategory = 'people' | 'places' | 'objects';
// Allow customs to be tagged distinctly (we don't use this for styling here)
type Category = BuiltinCategory | 'custom' | string;

interface RawCard {
  id?: string;
  label?: string;
  name?: string;
  image?: string;
  photo?: string;
  photoUrl?: string;
  imagePath?: string;
  audio?: string;
  audioUrl?: string;
  audioPath?: string;
  category?: string;
  createdAt?: number | string;
}

// Custom-category stored card shape (from your CustomCategoryPage)
interface RawCustomCard {
  id: string;
  categoryId: string;
  type: 'photo' | 'video' | 'manual';
  src: string;         // image/video url
  label?: string;
  audio?: string | null;
  duration?: number;
  createdAt: number;
}

interface UnifiedCard {
  id: string;
  label: string;
  image: string;
  category: Category;
  createdAt?: number;
  // distinguish origin so we can delete/update correctly
  origin: { kind: 'builtin'; key: 'peopleCards' | 'placesCards' | 'objectsCards' }
        | { kind: 'custom'; customId: string }
        | { kind: 'firebase'; id: string };
}

const CATEGORIES_KEY = 'alala_custom_categories_v1';
const CARDS_PREFIX   = 'alala_cards_';

@Component({
  selector: 'app-photo-memories',
  templateUrl: './photo-memories.page.html',
  styleUrls: ['./photo-memories.page.scss'],
  standalone: false
})
export class PhotoMemoriesPage implements OnInit, OnDestroy {
  isPatientMode = false;

  cards: UnifiedCard[] = [];
  idx = -1;

  // Gallery functionality
  showDetailModal = false;
  selectedCard: UnifiedCard | null = null;
  selectedIndex = -1;

  // Selection mode
  isSelectionMode = false;
  selectedCards = new Set<string>();

  // Touch/swipe handling
  private touchStartX = 0;
  private touchStartY = 0;
  private minSwipeDistance = 50;
  swipeOffset = 0;
  private isDragging = false;

  // Deletion state
  private isDeleting = false;
  private deletedCardIds = new Set<string>(); // Track recently deleted cards

   constructor(
    private alertCtrl: AlertController,
    private toastCtrl: ToastController,
    private firebaseService: FirebaseService,
    private cdr: ChangeDetectorRef,
    private ngZone: NgZone,
    private location: Location
  ) {}

  private onPatientModeChange = (e?: any) => {
    const v = e?.detail ?? localStorage.getItem('patientMode');
    this.isPatientMode = (v === true || v === 'true');
  };

  ngOnInit(): void {
    this.isPatientMode = localStorage.getItem('patientMode') === 'true';
    this.loadAll();
    console.log(`Photo Memories ngOnInit: loaded ${this.cards.length} cards, isPatientMode=${this.isPatientMode}`);
    if (this.cards.length > 0) this.idx = 0;

    // React to Patient Mode changes app-wide
    window.addEventListener('patientMode-changed', this.onPatientModeChange as any);
    // Live refresh when a flashcard is added anywhere in-app
    window.addEventListener('flashcard-added', this.onFlashcardAdded as any);
    // Live refresh when a flashcard is deleted anywhere in-app
    window.addEventListener('flashcard-deleted', this.onFlashcardDeleted as any);
    // Firebase subscription disabled - Photo Memories only loads from People, Places, Objects
    // this.attachFlashcardsSubscription();
    // window.addEventListener('storage', (ev: StorageEvent) => {
    //   if (ev.key === 'patientMode') this.onPatientModeChange();
    // });
  }

  ionViewWillEnter(): void {
    // Refresh patient mode and data each time we enter
    this.isPatientMode = localStorage.getItem('patientMode') === 'true';
    const prev = this.currentCard?.id;
    this.loadAll();
    if (this.cards.length === 0) { this.idx = -1; return; }
    const keep = prev ? this.cards.findIndex(c => c.id === prev) : -1;
    this.idx = keep >= 0 ? keep : Math.min(Math.max(this.idx, 0), this.cards.length - 1);
  }

  ngOnDestroy(): void {
    window.removeEventListener('patientMode-changed', this.onPatientModeChange as any);
    window.removeEventListener('flashcard-added', this.onFlashcardAdded as any);
    window.removeEventListener('flashcard-deleted', this.onFlashcardDeleted as any);
    // Firebase subscription removed - Photo Memories only loads from People, Places, Objects
  }

  // ===== Derived =====
  get hasCard(): boolean { return this.idx >= 0 && this.idx < this.cards.length; }
  get currentCard(): UnifiedCard | null { return this.hasCard ? this.cards[this.idx] : null; }

  imgSrc(card: UnifiedCard | null): string {
    return card?.image || '';
  }

  // ===== Load & normalize: Only People, Places, Objects =====
  private loadAll() {
    // Only load from People, Places, Objects - NO custom categories or Firebase
    const people  = this.readBuiltin('peopleCards',  'people');
    const places  = this.readBuiltin('placesCards',  'places');
    const objects = this.readBuiltin('objectsCards', 'objects');

    const all = [...people, ...places, ...objects];

    // Filter out recently deleted cards with extra logging
    const beforeFilter = all.length;
    const filtered = all.filter(card => {
      const isDeleted = this.deletedCardIds.has(card.id);
      if (isDeleted) {
        console.log('🚫 Filtering out deleted card:', card.id, card.label);
      }
      return !isDeleted;
    });
    const afterFilter = filtered.length;
    console.log(`🚫 Deleted cards filtered: ${beforeFilter} -> ${afterFilter} (removed: ${beforeFilter - afterFilter})`);

    // Global deduplication across all sources - use image URL as primary key
    const globalSeen = new Set<string>();
    const deduplicated = filtered.filter((card) => {
      // Use image URL as primary deduplication key (same image = same card)
      const imageKey = card.image;
      if (globalSeen.has(imageKey)) {
        console.log(`🔄 Duplicate image found and removed: ${card.label} (${card.image.substring(0, 50)}...)`);
        return false;
      }
      globalSeen.add(imageKey);
      return true;
    });

    // If duplicates were found, clean up localStorage to prevent future issues
    if (deduplicated.length < filtered.length) {
      console.log(`🧹 Found ${filtered.length - deduplicated.length} duplicates, cleaning up localStorage...`);
      this.cleanupDuplicateStorage(filtered, deduplicated);
    }

    // Sort newest first if createdAt exists
    deduplicated.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

    console.log(`loadAll: people=${people.length}, places=${places.length}, objects=${objects.length}, total=${all.length}, filtered=${filtered.length}, deduplicated=${deduplicated.length}`);
    this.cards = deduplicated;
  }

  private readBuiltin(key: 'peopleCards' | 'placesCards' | 'objectsCards', cat: BuiltinCategory): UnifiedCard[] {
    const user = this.firebaseService.getCurrentUser();
    const uid = user ? user.uid : 'anon';
    const scopedKey = `${key}_${uid}`;
    const raw = localStorage.getItem(scopedKey);
    console.log(`readBuiltin(${key}): scopedKey=${scopedKey}, raw=${raw ? 'exists' : 'null'}`);
    if (!raw) return [];
    try {
      const arr = JSON.parse(raw) as RawCard[];
      console.log(`readBuiltin(${key}): parsed ${arr.length} items`);
      
      // Migrate cards without IDs to have consistent IDs
      const migratedArr = this.migrateCardsWithIds(arr, key);
      if (migratedArr !== arr) {
        localStorage.setItem(scopedKey, JSON.stringify(migratedArr));
        console.log(`🔄 Migrated ${key} cards with IDs`);
      }
      
      // De-duplicate by label+image within the list
      const seen = new Set<string>();
      const unique = migratedArr.filter((c) => {
        const label = (c.label || c.name || '').toString().trim().toLowerCase();
        const image = (c.image || c.photo || c.photoUrl || c.imagePath || '').toString();
        const key = `${label}::${image}`;
        if (seen.has(key)) return false;
        seen.add(key); return true;
      });
      const result = unique
        .map((c, i) => this.normalizeBuiltin(c, cat, key, i))
        .filter((x): x is UnifiedCard => !!x && !!x.label && !!x.image);
      console.log(`readBuiltin(${key}): returning ${result.length} cards`);
      return result;
    } catch (e) {
      console.error(`readBuiltin(${key}) error:`, e);
      return [];
    }
  }

  private normalizeBuiltin(
    c: RawCard,
    category: BuiltinCategory,
    originKey: 'peopleCards' | 'placesCards' | 'objectsCards',
    i: number
  ): UnifiedCard | null {
    // Generate a consistent ID based on content, not timestamp
    const label = (c.label || c.name || '').toString().trim();
    const image = (c.image || c.photo || c.photoUrl || c.imagePath || '').toString().trim();
    
    // Create a consistent ID based on content hash
    const contentHash = this.createContentHash(label, image);
    const id = c.id || `${originKey}-${contentHash}`;
    
    if (!label || !image) return null;

    let createdAt: number | undefined;
    if (c.createdAt) {
      const n = typeof c.createdAt === 'string' ? Date.parse(c.createdAt) : c.createdAt;
      if (!Number.isNaN(n)) createdAt = typeof n === 'number' ? n : undefined;
    }

    return {
      id,
      label,
      image,
      category,
      createdAt,
      origin: { kind: 'builtin', key: originKey }
    };
    }

  // Custom categories methods removed - Photo Memories only loads from People, Places, Objects

  // Handle realtime insert events by reloading the unified list
  private onFlashcardAdded = (e: CustomEvent) => {
    console.log('📸 Photo Memories: Flashcard added event received', e.detail);
    
    // Only reload if it's a relevant category
    const category = e.detail?.category;
    if (!category || !['people', 'places', 'objects'].includes(category)) {
      console.log('📸 Photo Memories: Ignoring flashcard-added for category:', category);
      return;
    }
    
    console.log('📸 Photo Memories: Reloading for category:', category);
    // Rely on single-source reload to avoid double insertions
    const prev = this.currentCard?.id;
    this.loadAll();
    if (this.cards.length === 0) { this.idx = -1; return; }
    const keep = prev ? this.cards.findIndex(c => c.id === prev) : -1;
    this.idx = keep >= 0 ? keep : Math.min(Math.max(this.idx, 0), this.cards.length - 1);
  }

  // Handle realtime delete events by reloading the unified list
  private onFlashcardDeleted = (e: CustomEvent) => {
    console.log('🗑️ onFlashcardDeleted event received:', e.detail);
    
    // Don't reload if we're currently deleting (prevents race conditions)
    if (this.isDeleting) {
      console.log('🗑️ Ignoring flashcard-deleted event - currently deleting');
      return;
    }
    
    // Track the deleted card ID to prevent it from reappearing
    const deletedCardId = e.detail?.cardId;
    if (deletedCardId) {
      this.deletedCardIds.add(deletedCardId);
      console.log('🗑️ Added to deleted tracking:', deletedCardId);
    }
    
    // Only reload if the deletion came from another page
    // If it came from this page, we already handled the UI update
    if (e.detail?.fromCurrentPage) {
      console.log('🗑️ Ignoring flashcard-deleted event from current page');
      return;
    }
    
    console.log('🗑️ Received flashcard-deleted event from another page, reloading...');
    const prev = this.currentCard?.id;
    this.loadAll();
    if (this.cards.length === 0) { 
      this.idx = -1; 
      this.closeDetailView();
      return; 
    }
    const keep = prev ? this.cards.findIndex(c => c.id === prev) : -1;
    this.idx = keep >= 0 ? keep : Math.min(Math.max(this.idx, 0), this.cards.length - 1);
  }

  // Firebase subscription methods removed - Photo Memories only loads from People, Places, Objects

  // ===== Navigation =====
  prev() {
    if (!this.hasCard) return;
    this.idx = (this.idx - 1 + this.cards.length) % this.cards.length;
  }

  next() {
    if (!this.hasCard) return;
    this.idx = (this.idx + 1) % this.cards.length;
  }

  // ===== Delete (supports builtins + custom) =====
  async deleteCurrent() {
    if (this.isPatientMode || !this.currentCard) return;

    const alert = await this.alertCtrl.create({
      header: 'Delete Memory',
      message: `Remove "${this.currentCard.label}" from its category?`,
      buttons: [
        { text: 'Cancel', role: 'cancel' },
        { text: 'Delete', role: 'destructive', handler: () => this.performDelete([this.currentCard!]) }
      ]
    });
    await alert.present();
  }




  // ===== Toast helper =====
  private async toast(message: string, color: 'success' | 'warning' | 'danger' | 'primary' = 'primary') {
    const t = await this.toastCtrl.create({
      message,
      color,
      duration: 1700,
      position: 'bottom'
    });
    await t.present();
  }

  // ===== Refresh Data =====
  async refreshData() {
    console.log('📸 Photo Memories: Manual refresh triggered');
    
    // Reload all data (only from People, Places, Objects)
    this.loadAll();
    
    // Firebase subscription disabled - Photo Memories only loads from People, Places, Objects
    // this.attachFlashcardsSubscription();
    
    // Update UI
    this.cdr.detectChanges();
    
    console.log(`📸 Photo Memories: Refreshed with ${this.cards.length} cards`);
  }

  // ===== Force UI Update =====
  private forceUIUpdate() {
    this.ngZone.run(() => {
      this.cdr.detectChanges();
    });
  }

  // ===== Aggressive UI Update =====
  private forceCompleteUIUpdate() {
    this.ngZone.run(() => {
      // Force complete change detection cycle
      this.cdr.markForCheck();
      this.cdr.detectChanges();
      
      // Also trigger a manual refresh
      setTimeout(() => {
        this.cdr.detectChanges();
      }, 0);
    });
  }

  // ===== Debug UI State =====
  private debugUIState() {
    console.log('🔍 UI Debug State:');
    console.log('  - Total cards:', this.cards.length);
    console.log('  - Card IDs:', this.cards.map(c => c.id));
    console.log('  - Deleted IDs tracked:', Array.from(this.deletedCardIds));
    console.log('  - Selection mode:', this.isSelectionMode);
    console.log('  - Selected cards:', this.selectedCards.size);
  }

  // ===== TrackBy Function =====
  trackByCardId(index: number, card: UnifiedCard): string {
    return card.id;
  }

  // ===== Content Hash Function =====
  private createContentHash(label: string, image: string): string {
    // Create a simple hash based on content
    const content = `${label}|${image}`;
    let hash = 0;
    for (let i = 0; i < content.length; i++) {
      const char = content.charCodeAt(i);
      hash = ((hash << 5) - hash) + char;
      hash = hash & hash; // Convert to 32-bit integer
    }
    return Math.abs(hash).toString(36);
  }

  // ===== Migration Function =====
  private migrateCardsWithIds(cards: RawCard[], originKey: string): RawCard[] {
    let needsMigration = false;
    const migratedCards = cards.map((card, index) => {
      if (!card.id) {
        needsMigration = true;
        const label = (card.label || card.name || '').toString().trim();
        const image = (card.image || card.photo || card.photoUrl || card.imagePath || '').toString().trim();
        const contentHash = this.createContentHash(label, image);
        return { ...card, id: `${originKey}-${contentHash}` };
      }
      return card;
    });
    
    if (needsMigration) {
      console.log(`🔄 Migrated ${migratedCards.length} cards with IDs for ${originKey}`);
    }
    
    return migratedCards;
  }

  // Debug and cleanup methods removed - Photo Memories now only loads from People, Places, Objects

  // ===== Gallery Detail View =====
  openDetailView(card: UnifiedCard, index: number) {
    this.selectedCard = card;
    this.selectedIndex = index;
    this.showDetailModal = true;
  }

  closeDetailView() {
    this.showDetailModal = false;
    this.selectedCard = null;
    this.selectedIndex = -1;
  }

  nextImage() {
    if (this.selectedIndex < this.cards.length - 1) {
      this.selectedIndex++;
      this.selectedCard = this.cards[this.selectedIndex];
    }
  }

  prevImage() {
    if (this.selectedIndex > 0) {
      this.selectedIndex--;
      this.selectedCard = this.cards[this.selectedIndex];
    }
  }

  // ===== Touch/Swipe Handling =====
  onTouchStart(event: TouchEvent) {
    this.touchStartX = event.touches[0].clientX;
    this.touchStartY = event.touches[0].clientY;
    this.isDragging = true;
  }

  onTouchEnd(event: TouchEvent) {
    this.isDragging = false;
    
    const touchEndX = event.changedTouches[0].clientX;
    const touchEndY = event.changedTouches[0].clientY;
    
    const deltaX = touchEndX - this.touchStartX;
    const deltaY = touchEndY - this.touchStartY;
    
    // Check if it's a horizontal swipe (not vertical scroll)
    if (Math.abs(deltaX) > Math.abs(deltaY) && Math.abs(deltaX) > this.minSwipeDistance) {
      if (deltaX > 0) {
        // Swipe right - previous image
        this.prevImage();
      } else {
        // Swipe left - next image
        this.nextImage();
      }
    }
  }

  // ===== Gallery Swipe Methods =====
  onSwipeLeft() {
    // Swipe left - move to next set of photos
    this.swipeOffset -= 100;
    if (this.swipeOffset < -200) {
      this.swipeOffset = -200; // Limit swipe distance
    }
  }

  onSwipeRight() {
    // Swipe right - move to previous set of photos
    this.swipeOffset += 100;
    if (this.swipeOffset > 0) {
      this.swipeOffset = 0; // Don't swipe past start
    }
  }

  onTouchMove(event: TouchEvent) {
    if (!this.isDragging) return;
    
    const touchX = event.touches[0].clientX;
    const deltaX = touchX - this.touchStartX;
    
    // Update swipe offset with resistance
    this.swipeOffset = deltaX * 0.5;
    
    // Prevent default scrolling
    event.preventDefault();
  }

  // ===== Selection Mode =====
  toggleSelectionMode() {
    this.isSelectionMode = !this.isSelectionMode;
    if (!this.isSelectionMode) {
      this.selectedCards.clear();
    }
  }

  toggleCardSelection(cardId: string) {
    if (this.selectedCards.has(cardId)) {
      this.selectedCards.delete(cardId);
    } else {
      this.selectedCards.add(cardId);
    }
  }

  selectAllCards() {
    this.selectedCards.clear();
    this.cards.forEach(card => this.selectedCards.add(card.id));
    console.log('✅ Selected all cards:', this.selectedCards.size);
  }

  // ===== Delete Functionality =====
  async deleteCard(card: UnifiedCard, event: Event) {
    event.stopPropagation();
    
    const alert = await this.alertCtrl.create({
      header: 'Delete Memory',
      message: `Are you sure you want to delete "${card.label}"? This action cannot be undone.`,
      buttons: [
        { text: 'Cancel', role: 'cancel' },
        {
          text: 'Delete',
          role: 'destructive',
          handler: () => this.performDelete([card])
        }
      ]
    });
    await alert.present();
  }

  async deleteSelected() {
    if (this.selectedCards.size === 0) return;
    
    const selectedCardsList = this.cards.filter(card => this.selectedCards.has(card.id));
    
    const alert = await this.alertCtrl.create({
      header: 'Delete Memories',
      message: `Are you sure you want to delete ${this.selectedCards.size} memories? This action cannot be undone.`,
      buttons: [
        { text: 'Cancel', role: 'cancel' },
        {
          text: 'Delete',
          role: 'destructive',
          handler: () => {
            this.performDelete(selectedCardsList);
            return true;
          }
        }
      ]
    });
    await alert.present();
  }

  private async presentToast(message: string, color: 'success' | 'warning' | 'danger' | 'primary' = 'primary') {
    const toast = await this.toastCtrl.create({
      message,
      color,
      duration: 2000,
      position: 'bottom'
    });
    await toast.present();
  }

  private async performDelete(cardsToDelete: UnifiedCard[]) {
    console.log('🗑️ Starting deletion process for', cardsToDelete.length, 'cards');
    console.log('🗑️ Cards to delete:', cardsToDelete.map(c => ({ id: c.id, label: c.label, origin: c.origin })));
    
    // Set deletion flag to prevent Firebase override
    this.isDeleting = true;
    
    // Track deleted card IDs to prevent them from reappearing
    const cardsToDeleteIds = cardsToDelete.map(card => card.id);
    cardsToDeleteIds.forEach(id => this.deletedCardIds.add(id));
    
    try {
      // FIRST: Remove from UI immediately for instant feedback
      const beforeCount = this.cards.length;
      console.log('🗑️ Removing from UI immediately:', cardsToDeleteIds);
      
      this.cards = this.cards.filter(card => !cardsToDeleteIds.includes(card.id));
      const afterCount = this.cards.length;
      console.log('🗑️ UI updated: removed', beforeCount - afterCount, 'cards');
      
      // Clear selection
      this.selectedCards.clear();
      this.isSelectionMode = false;
      
      // Force immediate UI update
      this.forceCompleteUIUpdate();
      
      // Debug UI state after update
      this.debugUIState();
      
      // THEN: Delete from storage in background
      for (const card of cardsToDelete) {
        console.log('🗑️ Deleting card from storage:', card.id, card.label, card.origin);
        await this.deleteCardFromStorage(card);
      }
      
      // Wait a moment to ensure storage operations complete
      await new Promise(resolve => setTimeout(resolve, 100));
      
      // Verify UI update worked
      const remainingDeletedCards = this.cards.filter(card => cardsToDeleteIds.includes(card.id));
      if (remainingDeletedCards.length > 0) {
        console.warn('⚠️ Some cards were not removed from UI:', remainingDeletedCards.map(c => c.id));
        // Force another update
        this.cards = this.cards.filter(card => !cardsToDeleteIds.includes(card.id));
        this.forceCompleteUIUpdate();
      }
      
      await this.toast(`Deleted ${cardsToDelete.length} memories`, 'success');
      console.log('🗑️ Deletion completed successfully');
      
      // Verify deletion by checking storage
      await this.verifyDeletion(cardsToDelete);
      
      // Clear cache to prevent stale data
      this.clearCache();
      
      // Clear deletion flag
      this.isDeleting = false;
      
      // Keep deleted IDs tracked for a longer time to prevent reappearance
      setTimeout(() => {
        cardsToDeleteIds.forEach(id => this.deletedCardIds.delete(id));
        console.log('🗑️ Cleared deletion tracking for', cardsToDeleteIds.length, 'cards');
      }, 60000); // Clear after 60 seconds instead of 30
      
    } catch (error) {
      console.error('❌ Error deleting memories:', error);
      await this.toast('Error deleting memories', 'danger');
      
      // Clear deletion flag even on error
      this.isDeleting = false;
      
      // Remove from tracking on error
      cardsToDeleteIds.forEach(id => this.deletedCardIds.delete(id));
    }
  }

  private async verifyDeletion(deletedCards: UnifiedCard[]) {
    console.log('🔍 Verifying deletion...');
    
    for (const card of deletedCards) {
      if (card.origin.kind === 'builtin') {
        const storageKey = `${card.origin.key}_${this.firebaseService.getCurrentUser()?.uid || 'anon'}`;
        const existing = JSON.parse(localStorage.getItem(storageKey) || '[]');
        const found = existing.find((item: any) => item.id === card.id);
        if (found) {
          console.error('❌ VERIFICATION FAILED: Card still exists in storage:', card.id, found);
        } else {
          console.log('✅ VERIFICATION PASSED: Card removed from storage:', card.id);
        }
      } else if (card.origin.kind === 'custom') {
        const key = `${CARDS_PREFIX}${card.origin.customId}`;
        const existing = JSON.parse(localStorage.getItem(key) || '[]');
        const found = existing.find((item: any) => item.id === card.id);
        if (found) {
          console.error('❌ VERIFICATION FAILED: Card still exists in custom storage:', card.id, found);
        } else {
          console.log('✅ VERIFICATION PASSED: Card removed from custom storage:', card.id);
        }
      }
    }
    
    // Also check if cards are still in local array
    const stillInArray = this.cards.filter(card => deletedCards.some(deleted => deleted.id === card.id));
    if (stillInArray.length > 0) {
      console.error('❌ VERIFICATION FAILED: Cards still in local array:', stillInArray.map(c => c.id));
    } else {
      console.log('✅ VERIFICATION PASSED: All cards removed from local array');
    }
  }

  private clearCache() {
    try {
      const user = this.firebaseService.getCurrentUser();
      const uid = user ? user.uid : 'anon';
      const cacheKey = `photoMemoriesCache_${uid}`;
      localStorage.removeItem(cacheKey);
      console.log('🗑️ Cache cleared');
    } catch (e) {
      console.warn('Failed to clear cache:', e);
    }
  }

  private async deleteCardFromStorage(card: UnifiedCard) {
    console.log('🗑️ deleteCardFromStorage called for:', {
      id: card.id,
      label: card.label,
      origin: card.origin,
      category: card.category
    });
    
    try {
      // Delete from Firebase first (for all card types that might exist in Firebase)
      try {
        const firebaseId = card.origin.kind === 'firebase' ? card.origin.id : card.id;
        console.log('🗑️ Attempting Firebase deletion for:', firebaseId, card.category);
        await this.firebaseService.deleteFlashcard(firebaseId, card.category);
        console.log('✅ Firebase deletion successful');
      } catch (firebaseError) {
        console.log('ℹ️ Firebase deletion failed or card not in Firebase:', firebaseError);
        // Continue with local storage deletion even if Firebase fails
      }
      
      // Delete from local storage - only handle builtin categories (People, Places, Objects)
      if (card.origin.kind === 'builtin') {
        const storageKey = `${card.origin.key}_${this.firebaseService.getCurrentUser()?.uid || 'anon'}`;
        console.log('🗑️ Deleting from builtin storage:', storageKey);
        const existing = JSON.parse(localStorage.getItem(storageKey) || '[]');
        const beforeCount = existing.length;
        console.log('🗑️ Before deletion - found cards:', existing.map((c: any) => ({ id: c.id, label: c.label || c.name })));
        
        const updated = existing.filter((item: any) => {
          const matches = item.id !== card.id;
          if (!matches) {
            console.log('🗑️ Found card to delete:', { 
              itemId: item.id, 
              cardId: card.id, 
              itemLabel: item.label || item.name,
              cardLabel: card.label 
            });
          }
          return matches;
        });
        const afterCount = updated.length;
        localStorage.setItem(storageKey, JSON.stringify(updated));
        console.log(`✅ Builtin storage deletion: ${beforeCount} -> ${afterCount} (removed: ${beforeCount - afterCount})`);
        
        if (beforeCount === afterCount) {
          console.warn('⚠️ Card was not found in builtin storage:', card.id);
          console.warn('⚠️ Available IDs in storage:', existing.map((c: any) => c.id));
        }
      } else {
        console.warn('⚠️ Photo Memories only handles builtin categories (People, Places, Objects). Ignoring:', card.origin);
      }
      
      // Dispatch event to sync with other pages (but not to ourselves)
      window.dispatchEvent(new CustomEvent('flashcard-deleted', {
        detail: { cardId: card.id, category: card.category, fromCurrentPage: true }
      }));
      console.log('✅ Sync event dispatched');
    } catch (error) {
      console.error('❌ Error deleting card from storage:', error);
      throw error;
    }
  }

  // ===== Automatic Cleanup Methods =====
  private cleanupDuplicateStorage(allCards: UnifiedCard[], deduplicatedCards: UnifiedCard[]) {
    // Get the unique images that should remain
    const validImages = new Set(deduplicatedCards.map(card => card.image));
    
    // Clean up builtin categories
    const builtinCategories = ['people', 'places', 'objects'] as const;
    builtinCategories.forEach(cat => {
      const key = `${cat}Cards_${this.firebaseService.getCurrentUser()?.uid || 'anon'}`;
      const existing = JSON.parse(localStorage.getItem(key) || '[]');
      const cleaned = existing.filter((item: any) => {
        const image = item.image || item.photo || item.photoUrl || item.imagePath || '';
        return validImages.has(image);
      });
      
      if (cleaned.length !== existing.length) {
        console.log(`🧹 Cleaned ${cat}: ${existing.length} -> ${cleaned.length}`);
        localStorage.setItem(key, JSON.stringify(cleaned));
      }
    });
    
    // Clean up custom categories
    const customKeys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.startsWith('Cards_')) {
        customKeys.push(key);
      }
    }
    
    customKeys.forEach(key => {
      const existing = JSON.parse(localStorage.getItem(key) || '[]');
      const cleaned = existing.filter((item: any) => {
        const image = item.src || item.image || '';
        return validImages.has(image);
      });
      
      if (cleaned.length !== existing.length) {
        console.log(`🧹 Cleaned custom ${key}: ${existing.length} -> ${cleaned.length}`);
        localStorage.setItem(key, JSON.stringify(cleaned));
      }
    });
    
    // Also clean up localStorage duplicates
    this.cleanupLocalStorageDuplicates(allCards, deduplicatedCards);
  }
  
  private cleanupLocalStorageDuplicates(allCards: UnifiedCard[], deduplicatedCards: UnifiedCard[]) {
    // Get the unique images that should remain
    const validImages = new Set(deduplicatedCards.map(card => card.image));
    
    // Clean up builtin categories
    const builtinCategories = ['people', 'places', 'objects'] as const;
    builtinCategories.forEach(cat => {
      const key = `${cat}Cards_${this.firebaseService.getCurrentUser()?.uid || 'anon'}`;
      const existing = JSON.parse(localStorage.getItem(key) || '[]');
      const cleaned = existing.filter((item: any) => {
        const image = item.image || item.photo || item.photoUrl || item.imagePath || '';
        return validImages.has(image);
      });
      
      if (cleaned.length !== existing.length) {
        console.log(`🧹 Cleaned ${cat}: ${existing.length} -> ${cleaned.length}`);
        localStorage.setItem(key, JSON.stringify(cleaned));
      }
    });
    
    // Clean up custom categories
    const customKeys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.startsWith('Cards_')) {
        customKeys.push(key);
      }
    }
    
    customKeys.forEach(key => {
      const existing = JSON.parse(localStorage.getItem(key) || '[]');
      const cleaned = existing.filter((item: any) => {
        const image = item.src || item.image || '';
        return validImages.has(image);
      });
      
      if (cleaned.length !== existing.length) {
        console.log(`🧹 Cleaned custom ${key}: ${existing.length} -> ${cleaned.length}`);
        localStorage.setItem(key, JSON.stringify(cleaned));
      }
    });
  }

  // ===== Helper Methods =====
  getCategoryName(category: string): string {
    const categoryNames: { [key: string]: string } = {
      'people': 'People',
      'places': 'Places', 
      'objects': 'Objects',
      'custom': 'Custom Category'
    };
    return categoryNames[category] || category;
  }

  formatTime(seconds: number): string {
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${secs.toString().padStart(2, '0')}`;
  }

  goBack() {
    this.location.back();
  }
}