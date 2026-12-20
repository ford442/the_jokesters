/**
 * The show's senses: see the viewer (webcam snapshot or uploaded image) and hear them
 * (Web Speech recognition + a short raw mic sample for voice matching).
 *
 * Browser-only I/O. Every capture is user-initiated (button press) and stays in memory /
 * local IndexedDB; nothing is uploaded. Call `dispose()` to release camera and mic.
 */
import { medianPitchHz } from './voicePitch'

export type ImageSource = 'webcam' | 'upload'
export interface ViewerImage {
  dataUrl: string
  source: ImageSource
  at: number
}

/** Prefix of the chat line a snapshot/upload sends into a running scene (modes may match on it). */
export const PHOTO_LINE_PREFIX = '📷'

/** Long edge of stored snapshots — enough for a VLM, small enough for IndexedDB and prompts. */
export const SNAPSHOT_MAX_EDGE = 512

type Listener<T> = (v: T) => void

interface SpeechRecognitionLike {
  continuous: boolean
  interimResults: boolean
  lang: string
  onresult: ((e: { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null
  onerror: ((e: { error: string }) => void) | null
  onend: (() => void) | null
  start(): void
  stop(): void
}

function speechCtor(): (new () => SpeechRecognitionLike) | null {
  const w = window as unknown as Record<string, unknown>
  return (w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null) as (new () => SpeechRecognitionLike) | null
}

function drawScaled(src: CanvasImageSource, w: number, h: number): string {
  const scale = Math.min(1, SNAPSHOT_MAX_EDGE / Math.max(w, h))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(w * scale))
  canvas.height = Math.max(1, Math.round(h * scale))
  canvas.getContext('2d')!.drawImage(src, 0, 0, canvas.width, canvas.height)
  return canvas.toDataURL('image/jpeg', 0.82)
}

export class ViewerSenses {
  private camStream: MediaStream | null = null
  private video: HTMLVideoElement | null = null
  private recognition: SpeechRecognitionLike | null = null
  private wantListening = false
  private latest: ViewerImage | null = null
  private imageListeners = new Set<Listener<ViewerImage>>()
  private speechListeners = new Set<Listener<{ text: string; final: boolean }>>()
  private stateListeners = new Set<Listener<void>>()

  get cameraOn(): boolean { return this.camStream !== null }
  get listening(): boolean { return this.wantListening }
  get speechSupported(): boolean { return speechCtor() !== null }
  get cameraSupported(): boolean { return !!navigator.mediaDevices?.getUserMedia }
  latestImage(): ViewerImage | null { return this.latest }

  onImage(fn: Listener<ViewerImage>): () => void { this.imageListeners.add(fn); return () => this.imageListeners.delete(fn) }
  onSpeech(fn: Listener<{ text: string; final: boolean }>): () => void { this.speechListeners.add(fn); return () => this.speechListeners.delete(fn) }
  onStateChange(fn: Listener<void>): () => void { this.stateListeners.add(fn); return () => this.stateListeners.delete(fn) }
  private emitState() { for (const fn of this.stateListeners) fn() }

  /** Live preview element (muted, inline) — attach it wherever the UI wants a mirror. */
  getPreviewVideo(): HTMLVideoElement | null { return this.video }

  async startCamera(): Promise<void> {
    if (this.camStream) return
    this.camStream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' }, audio: false })
    const v = document.createElement('video')
    v.muted = true
    v.playsInline = true
    v.srcObject = this.camStream
    await v.play().catch(() => { /* preview may need a gesture; snapshots still work after metadata */ })
    this.video = v
    this.emitState()
  }

  stopCamera(): void {
    this.camStream?.getTracks().forEach((t) => t.stop())
    this.camStream = null
    if (this.video) this.video.srcObject = null
    this.video = null
    this.emitState()
  }

  /** Grab a frame from the running camera. Null when the camera is off or not ready. */
  snapshot(): ViewerImage | null {
    const v = this.video
    if (!v || !v.videoWidth) return null
    return this.publish({ dataUrl: drawScaled(v, v.videoWidth, v.videoHeight), source: 'webcam', at: Date.now() })
  }

  /** Downscale an uploaded image file. Rejects non-images. */
  async loadImageFile(file: File): Promise<ViewerImage> {
    if (!file.type.startsWith('image/')) throw new Error('Please choose an image file')
    const bitmap = await createImageBitmap(file)
    try {
      return this.publish({ dataUrl: drawScaled(bitmap, bitmap.width, bitmap.height), source: 'upload', at: Date.now() })
    } finally {
      bitmap.close()
    }
  }

  private publish(img: ViewerImage): ViewerImage {
    this.latest = img
    for (const fn of this.imageListeners) fn(img)
    return img
  }

  /** Continuous recognition; interim results stream to onSpeech listeners, finals too. */
  startListening(lang = navigator.language || 'en-US'): boolean {
    const Ctor = speechCtor()
    if (!Ctor) return false
    this.wantListening = true
    if (!this.recognition) {
      const r = new Ctor()
      r.continuous = true
      r.interimResults = true
      r.lang = lang
      r.onresult = (e) => {
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const res = e.results[i]
          const text = res[0].transcript.trim()
          if (text) for (const fn of this.speechListeners) fn({ text, final: res.isFinal })
        }
      }
      r.onerror = (e) => {
        // 'no-speech' / 'aborted' are routine; permission errors stop listening for good.
        if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
          this.wantListening = false
          this.emitState()
        }
      }
      // Chrome ends continuous sessions after silence — restart while the user wants the mic on.
      r.onend = () => {
        if (this.wantListening) {
          try { r.start() } catch { /* already started */ }
        }
      }
      this.recognition = r
    }
    try { this.recognition.start() } catch { /* already running */ }
    this.emitState()
    return true
  }

  stopListening(): void {
    this.wantListening = false
    try { this.recognition?.stop() } catch { /* not running */ }
    this.emitState()
  }

  /**
   * Record `ms` of raw mic audio (separate from recognition) for voice matching.
   * Returns the WebM/Opus blob and its median pitch.
   */
  async recordVoiceSample(ms = 5000): Promise<{ blob: Blob; pitchHz: number | null }> {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } })
    try {
      const ctx = new AudioContext()
      const src = ctx.createMediaStreamSource(stream)
      const proc = ctx.createAnalyser()
      proc.fftSize = 2048
      src.connect(proc)
      const chunks: Float32Array[] = []
      const frame = new Float32Array(proc.fftSize)
      const recorder = new MediaRecorder(stream)
      const parts: Blob[] = []
      recorder.ondataavailable = (e) => { if (e.data.size) parts.push(e.data) }
      recorder.start()
      const started = performance.now()
      await new Promise<void>((resolve) => {
        const tick = () => {
          proc.getFloatTimeDomainData(frame)
          chunks.push(frame.slice())
          if (performance.now() - started >= ms) resolve()
          else setTimeout(tick, 40)
        }
        tick()
      })
      const stopped = new Promise<void>((r) => { recorder.onstop = () => r() })
      recorder.stop()
      await stopped
      const rate = ctx.sampleRate
      void ctx.close()
      // Analyser snapshots overlap; median pitch over all of them is robust to that.
      const all = new Float32Array(chunks.length * frame.length)
      chunks.forEach((c, i) => all.set(c, i * frame.length))
      return { blob: new Blob(parts, { type: recorder.mimeType || 'audio/webm' }), pitchHz: medianPitchHz(all, rate) }
    } finally {
      stream.getTracks().forEach((t) => t.stop())
    }
  }

  dispose(): void {
    this.stopListening()
    this.recognition = null
    this.stopCamera()
    this.imageListeners.clear()
    this.speechListeners.clear()
    this.stateListeners.clear()
  }
}
