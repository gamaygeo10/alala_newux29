import { Injectable } from '@angular/core';
import { CanActivate, Router } from '@angular/router';
import { FirebaseService } from '../services/firebase.service';

@Injectable({
  providedIn: 'root'
})
export class AuthGuard implements CanActivate {
  
  constructor(
    private router: Router,
    private firebaseService: FirebaseService
  ) {}
  
  canActivate(): boolean {
    const isLoggedIn = localStorage.getItem('userLoggedIn') === 'true';
    const storedUserId = localStorage.getItem('userId');
    const currentUser = this.firebaseService.getCurrentUser();
    
    // For security code login, we allow access if localStorage indicates login
    // even if Firebase auth doesn't match (getCurrentUser returns null)
    if (isLoggedIn && storedUserId) {
      return true;
    }
    
    // For regular Firebase auth login, require both localStorage and Firebase auth
    if (!isLoggedIn || !currentUser) {
      this.router.navigate(['/login']);
      return false;
    }
    
    return true;
  }
}
