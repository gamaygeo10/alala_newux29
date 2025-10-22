import { Injectable } from '@angular/core';
import { Camera, CameraResultType, CameraSource } from '@capacitor/camera';
import { Capacitor } from '@capacitor/core';
import { Filesystem, Directory } from '@capacitor/filesystem';
import { FilePicker } from '@capawesome/capacitor-file-picker';
import { VoiceRecorder } from 'capacitor-voice-recorder';

@Injectable({ providedIn: 'root' })
export class MediaService {
  private mediaRecorder: MediaRecorder | null = null;
  private audioChunks: BlobPart[] = [];
  private isRecording = false;
  private stream: MediaStream | null = null;
  private webMime = 'audio/webm;codecs=opus';

  constructor() {}

  /* -------------------- IMAGE -------------------- */
  async takePhoto(): Promise<string> {
    try {
      console.log('📸 Taking photo with camera...');
      
      const image = await Camera.getPhoto({
        quality: 80,
        resultType: CameraResultType.DataUrl,
        source: CameraSource.Camera,
        allowEditing: false,
        correctOrientation: true,
        saveToGallery: true // Save to device gallery
      });
      
      console.log('📸 Camera photo result:', image.dataUrl ? 'Success' : 'Failed');
      return image.dataUrl!;
      
    } catch (error) {
      console.error('📸 Camera photo failed:', error);
      throw new Error('Failed to take photo');
    }
  }

  async chooseFromGallery(): Promise<string> {
    try {
      console.log('📷 Choosing image from gallery...');
      
      // Try using FilePicker first for better Android compatibility
      if (Capacitor.isNativePlatform()) {
        try {
          const result = await FilePicker.pickFiles({ 
            types: ['image/*']
          });
          
          if (result.files?.length) {
            const file = result.files[0];
            console.log('📷 FilePicker selected file:', file);
            
            // Handle different file formats
            if ((file as any).data) {
              // Base64 data provided
              const dataUrl = (file as any).data.startsWith('data:')
                ? (file as any).data
                : `data:${file.mimeType || 'image/jpeg'};base64,${(file as any).data}`;
              console.log('📷 Using base64 data from FilePicker');
              return dataUrl;
            }
            
            if ((file as any).blob) {
              // Blob provided - convert to data URL
              const blob: Blob = (file as any).blob;
              const dataUrl = await this.blobToDataUrl(blob);
              console.log('📷 Using blob data from FilePicker');
              return dataUrl;
            }
            
            if (file.path) {
              // Native path - convert for WebView
              const webviewUrl = Capacitor.convertFileSrc(file.path);
              console.log('📷 Using native path from FilePicker:', webviewUrl);
              return webviewUrl;
            }
          }
        } catch (filePickerError) {
          console.warn('📷 FilePicker failed, falling back to Camera plugin:', filePickerError);
        }
      }
      
      // Fallback to Camera plugin
      const image = await Camera.getPhoto({
        quality: 80,
        resultType: CameraResultType.DataUrl,
        source: CameraSource.Photos,
        allowEditing: false,
        correctOrientation: true
      });
      
      console.log('📷 Camera plugin result:', image.dataUrl ? 'Success' : 'Failed');
      return image.dataUrl!;
      
    } catch (error) {
      console.error('📷 Gallery selection failed:', error);
      throw new Error('Failed to select image from gallery');
    }
  }

  /* -------------------- AUDIO RECORD -------------------- */
  async recordAudio(): Promise<void> {
  if (this.isRecording) throw new Error('Already recording');

  if (Capacitor.isNativePlatform()) {
    const perm = await VoiceRecorder.requestAudioRecordingPermission();
    if (!perm.value) throw new Error('Microphone permission denied');
    await VoiceRecorder.startRecording();       // starts immediately on native
    this.isRecording = true;
    return;                                     // resolves when recording has started
  }

  // Web - Enhanced audio constraints for better echo cancellation
  const constraints: any = {
    audio: { 
      echoCancellation: { exact: true }, // Force echo cancellation
      noiseSuppression: { exact: true }, // Force noise suppression
      autoGainControl: { exact: true }, // Force auto gain control
      sampleRate: { ideal: 44100 }, // Use standard sample rate to avoid timing issues
      channelCount: { exact: 1 }, // Force mono to reduce echo
      // Google-specific constraints
      googEchoCancellation: true, // Google-specific echo cancellation
      googAutoGainControl: true, // Google-specific auto gain
      googNoiseSuppression: true, // Google-specific noise suppression
      googHighpassFilter: true, // Google-specific high-pass filter
      googTypingNoiseDetection: true, // Google-specific typing noise detection
      googAudioMirroring: false // Disable audio mirroring
    },
  };
  
  console.log('🎤 Requesting audio stream with enhanced echo cancellation...');
  this.stream = await navigator.mediaDevices.getUserMedia(constraints);
  
  // Log the actual constraints that were applied
  const audioTrack = this.stream.getAudioTracks()[0];
  const settings = audioTrack.getSettings();
  console.log('🎤 Actual audio settings:', settings);

  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/ogg;codecs=opus',
    'audio/ogg',
  ];
  const supported = candidates.find((c) => (window as any).MediaRecorder?.isTypeSupported?.(c));
  this.webMime = supported ?? 'audio/webm';

  this.mediaRecorder = new MediaRecorder(this.stream, { 
    mimeType: this.webMime,
    audioBitsPerSecond: 128000 // Standard bitrate to avoid artifacts
  });
  this.audioChunks = [];

  // Resolve only when the recorder actually starts
  await new Promise<void>((resolve, reject) => {
    const onStart = () => {
      this.mediaRecorder!.removeEventListener('start', onStart);
      this.isRecording = true;
      resolve();
    };
    const onError = (e: any) => {
      this.mediaRecorder?.removeEventListener('start', onStart);
      console.error('MediaRecorder error', e);
      this.cleanup();
      reject(e);
    };

    this.mediaRecorder!.addEventListener('start', onStart);
    this.mediaRecorder!.addEventListener('error', onError);

    this.mediaRecorder!.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) this.audioChunks.push(e.data);
    };

    try {
      this.mediaRecorder!.start(); // no timeslice → capture from the exact start
    } catch (err) {
      onError(err);
    }
  });
}


  async stopRecording(): Promise<string> {
    if (!this.isRecording) throw new Error('Not currently recording');

    if (Capacitor.isNativePlatform()) {
      const result = await VoiceRecorder.stopRecording();
      this.isRecording = false;

      const b64 = result?.value?.recordDataBase64;
      const mime = result?.value?.mimeType || 'audio/aac';
      if (!b64) throw new Error('No audio captured');

      // Return data URL directly (not blob URL) so it persists across sessions
      const dataUrl = `data:${mime};base64,${b64}`;

      // Optional: persist to filesystem
      try {
        const ext = mime.includes('mp4') || mime.includes('m4a') ? 'm4a' : 'aac';
        await Filesystem.writeFile({
          path: `voice_recording_${Date.now()}.${ext}`,
          data: b64,
          directory: Directory.Data,
        });
      } catch { /* ignore */ }

      return dataUrl;
    }

    // Web - convert blob to data URL for persistent storage
    const dataUrl = await new Promise<string>((resolve, reject) => {
      if (!this.mediaRecorder) {
        this.cleanup();
        return reject(new Error('No active recorder'));
      }

      this.mediaRecorder.onstop = async () => {
        try {
          if (!this.audioChunks.length) throw new Error('No audio data recorded');
          const mime = this.webMime.includes('ogg') ? 'audio/ogg' : 'audio/webm';
          const blob = new Blob(this.audioChunks, { type: mime });

          // Convert blob to data URL for persistent storage
          const reader = new FileReader();
          reader.onload = () => {
            const result = reader.result as string;
            this.cleanup();
            resolve(result);
          };
          reader.onerror = (err) => {
            this.cleanup();
            reject(err);
          };
          reader.readAsDataURL(blob);
        } catch (err) {
          this.cleanup();
          reject(err);
        }
      };

      this.mediaRecorder!.stop();
    });

    return dataUrl;
  }

  isCurrentlyRecording(): boolean {
    return this.isRecording;
  }

  /* -------------------- PICK AUDIO FILE -------------------- */
  async pickAudioFile(): Promise<{ url: string; base64?: string; mimeType: string; fileName?: string }> {
    try {
      console.log('🎵 Starting audio file picker...');
      const result = await FilePicker.pickFiles({ 
        types: ['audio/*']
      });
      console.log('🎵 File picker result:', result);
      
      if (!result.files?.length) {
        console.log('🎵 No audio files selected');
        throw new Error('No audio selected');
      }
      
      const f = result.files[0];
      console.log('🎵 Selected audio file:', f);

      // Web: Blob available - convert to data URL for persistent storage
      if ((f as any).blob) {
        console.log('🎵 Processing blob audio file');
        const blob: Blob = (f as any).blob;
        const base64 = await this.blobToDataUrl(blob);
        // Return data URL as both url and base64 for persistent storage
        return { 
          url: base64, 
          base64, 
          mimeType: f.mimeType || blob.type || 'audio/mpeg', 
          fileName: f.name 
        };
      }

      // Base64 provided by plugin - already in data URL format
      if ((f as any).data) {
        console.log('🎵 Processing base64 audio data');
        const dataUrl = (f as any).data.startsWith('data:')
          ? (f as any).data
          : `data:${f.mimeType || 'audio/mpeg'};base64,${(f as any).data}`;
        return { 
          url: dataUrl, 
          base64: dataUrl, 
          mimeType: f.mimeType || 'audio/mpeg', 
          fileName: f.name 
        };
      }

      // Native path → convert for WebView playback
      if (f.path) {
        console.log('🎵 Processing native audio path');
        const webviewUrl = Capacitor.convertFileSrc(f.path);
        return { 
          url: webviewUrl, 
          mimeType: f.mimeType || 'audio/mpeg', 
          fileName: f.name 
        };
      }

      console.error('🎵 Unsupported audio file payload:', f);
      throw new Error('Unsupported audio file payload from picker');
    } catch (error) {
      console.error('🎵 Audio file picker error:', error);
      throw error;
    }
  }

  /* -------------------- PICK VIDEO FILE -------------------- */
  async pickVideoFile(): Promise<{ url: string; base64?: string; mimeType: string; fileName?: string }> {
    try {
      console.log('🎬 Starting video file picker...');
      const result = await FilePicker.pickFiles({ 
        types: ['video/*']
      });
      console.log('🎬 File picker result:', result);
      
      if (!result.files?.length) {
        console.log('🎬 No video files selected');
        throw new Error('No video selected');
      }
      
      const f = result.files[0];
      console.log('🎬 Selected video file:', f);

      // Web: Blob available - convert to data URL for persistent storage
      if ((f as any).blob) {
        console.log('🎬 Processing blob video file');
        const blob: Blob = (f as any).blob;
        const base64 = await this.blobToDataUrl(blob);
        // Return data URL as both url and base64 for persistent storage
        return { 
          url: base64, 
          base64, 
          mimeType: f.mimeType || blob.type || 'video/mp4', 
          fileName: f.name 
        };
      }

      // Base64 provided by plugin - already in data URL format
      if ((f as any).data) {
        console.log('🎬 Processing base64 video data');
        const dataUrl = (f as any).data.startsWith('data:')
          ? (f as any).data
          : `data:${f.mimeType || 'video/mp4'};base64,${(f as any).data}`;
        return { 
          url: dataUrl, 
          base64: dataUrl, 
          mimeType: f.mimeType || 'video/mp4', 
          fileName: f.name 
        };
      }

      // Native path → convert for WebView playback
      if (f.path) {
        console.log('🎬 Processing native video path');
        const webviewUrl = Capacitor.convertFileSrc(f.path);
        return { 
          url: webviewUrl, 
          mimeType: f.mimeType || 'video/mp4', 
          fileName: f.name 
        };
      }

      console.error('🎬 Unsupported video file payload:', f);
      throw new Error('Unsupported video file payload from picker');
    } catch (error) {
      console.error('🎬 Video file picker error:', error);
      throw error;
    }
  }

  /* -------------------- INTERNAL -------------------- */
  private cleanup() {
    this.isRecording = false;
    this.audioChunks = [];
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    this.mediaRecorder = null;
  }

  private blobToDataUrl(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result as string);
      r.onerror = reject;
      r.readAsDataURL(blob);
    });
  }

  private async dataUrlToBlob(dataUrl: string): Promise<Blob> {
    const res = await fetch(dataUrl);
    return await res.blob();
  }
}
