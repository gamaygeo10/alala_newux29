import { Component, OnInit } from '@angular/core';
import { Location } from '@angular/common';
import { FirebaseService } from '../../services/firebase.service';
import { Firestore, doc, getDoc } from '@angular/fire/firestore';

interface CaregiverInfo {
  name: string;
  email: string;
  phone?: string;
}

interface PatientInfo {
  name: string;
  age: number;
  gender?: string;
  username?: string;
}

@Component({
  selector: 'app-profile',
  templateUrl: './profile.page.html',
  styleUrls: ['./profile.page.scss'],
  standalone: false
})
export class ProfilePage implements OnInit {
  
  caregiverInfo: CaregiverInfo | null = null;
  patientInfo: PatientInfo | null = null;
  accountCreated: Date | null = null;
  isPatientMode: boolean = false;
  patientId: string = '';

  constructor(
    private location: Location,
    private firebaseService: FirebaseService,
    private firestore: Firestore
  ) {}

  ngOnInit() {
    this.loadProfileData();
    this.loadPatientInfo();
    this.checkPatientMode();
  }

  goBack() {
    this.location.back();
  }

  onPatientModeToggle() {
    this.isPatientMode = !this.isPatientMode;
    
  }

  private async loadProfileData() {
    try {
      
      const user = await this.firebaseService.getCurrentUser();
      if (user) {
        this.caregiverInfo = {
          name: user.displayName || 'Caregiver',
          email: user.email || 'No email provided',
          phone: user.phoneNumber || undefined
        };
        
        
        this.patientId = user.uid.substring(0, 8).toUpperCase();
        
        
        if (user.metadata?.creationTime) {
          this.accountCreated = new Date(user.metadata.creationTime);
        }
      }
    } catch (error) {
    }
  }

  private async loadPatientInfo() {
    try {
      
      const storedPatientInfo = localStorage.getItem('patientDetails');
      if (storedPatientInfo) {
        const parsed = JSON.parse(storedPatientInfo);
        this.patientInfo = {
          name: parsed.name,
          age: parsed.age,
          gender: parsed.sex, 
          username: parsed.username || undefined
        };
        return;
      }

      
      const user = await this.firebaseService.getCurrentUser();
      if (user) {
        const patientDocRef = doc(this.firestore, 'users', user.uid, 'patientInfo', user.uid);
        const patientDoc = await getDoc(patientDocRef);
        
        if (patientDoc.exists()) {
          const patientData = patientDoc.data();
          this.patientInfo = {
            name: patientData['name'],
            age: patientData['age'],
            gender: patientData['sex'], 
            username: patientData['username'] || undefined
          };
          
          localStorage.setItem('patientDetails', JSON.stringify(this.patientInfo));
        }
      }
    } catch (error) {
      console.error('Error loading patient info:', error);
    }
  }

  private checkPatientMode() {
    
    const patientMode = localStorage.getItem('patientMode');
    this.isPatientMode = patientMode === 'true';
  }
}
