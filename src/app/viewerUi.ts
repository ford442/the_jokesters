/**
 * Viewer bar: lets the show see (📷 camera / 🖼 upload) and hear (🎤 speech recognition) the
 * person watching, and shows the Uno Secundo profile meter with a "Forget me" button.
 *
 * - The voice sample can be re-recorded, and ▶ plays the double's voice. It is only ever recorded here,
 *   by the viewer: no voice files are accepted.
 * - Final speech transcripts are sent exactly like typed chat (so every mode can hear you).
 * - A snapshot/upload during a running scene is announced to the cast as a `📷` line, so any
 *   mode can riff on it; Uno Secundo additionally files it in the profile.
 * DOM via `h()` (no innerHTML: transcripts and profile text are user content).
 */
import { h, setChildren } from '../ui/dashboard/dom'
import type { Scope } from '../utils/lifecycle'
import type { Director } from '../Director/Director'
import type { ViewerHub } from '../viewer/ViewerHub'
import { profileCompleteness } from '../viewer/unoSecundoProfile'
import { PHOTO_LINE_PREFIX } from '../viewer/ViewerSenses'

const VOICE_SAMPLE_MS = 5000
const PREVIEW_LINE = "Hi, I'm you."

export interface ViewerUiDeps {
  viewer: ViewerHub
  scope: Scope
  userInput: HTMLInputElement
  sendBtn: HTMLButtonElement
  getDirector: () => Director | null
  /** True while the cast is talking — speech heard then is likely the speakers, not the viewer. */
  isCastSpeaking?: () => boolean
  /** Say a line in the double's voice. */
  speakAsDouble: (text: string) => Promise<void>
  onStatus: (text: string, color?: string) => void
}

const BTN: Partial<CSSStyleDeclaration> = {
  padding: '3px 8px', fontSize: '0.8em', background: '#0f3460', border: '1px solid #444',
  borderRadius: '4px', color: '#ddd', cursor: 'pointer',
}

function button(label: string, title: string): HTMLButtonElement {
  const b = h('button', { style: BTN, type: 'button' }, label)
  b.title = title
  return b
}

export function wireViewerUi(deps: ViewerUiDeps): void {
  const { viewer, scope, userInput, sendBtn, getDirector, onStatus, isCastSpeaking, speakAsDouble } = deps
  const senses = viewer.senses
  const anchor = document.getElementById('chat-log')
  if (!anchor?.parentElement) return

  const camBtn = button('📷 Camera', 'Let the cast see you (webcam stays on this device)')
  const snapBtn = button('📸 Snap', 'Show the cast a snapshot')
  const uploadBtn = button('🖼 Photo', 'Upload a photo to show the cast')
  const micBtn = button('🎤 Mic', 'Talk instead of typing (speech recognition)')
  const voiceBtn = button('🎙 Voice sample', 'Record 5 s of your own voice so your Uno Secundo double sounds like you (stays on this device)')
  const hearBtn = button('▶ Hear it', 'Hear your double say a line. The first time, this downloads about 34 MB.')
  const forgetBtn = button('🗑 Forget me', 'Delete your Uno Secundo profile, photos, voice sample and face/voice prints from this browser')
  const file = h('input', { type: 'file', style: { display: 'none' } })
  file.accept = 'image/*'
  const preview = h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center' } })
  const interim = h('span', { style: { color: '#888', fontStyle: 'italic', fontSize: '0.8em' } })
  const meter = h('span', { style: { fontSize: '0.75em', color: '#c56cf0' } })
  snapBtn.style.display = 'none'
  if (!senses.cameraSupported) camBtn.disabled = true
  if (!senses.speechSupported) { micBtn.disabled = true; micBtn.title = 'Speech recognition is not supported in this browser' }

  const bar = h('div', { className: 'viewer-bar', style: { display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center', margin: '6px 0' } },
    camBtn, snapBtn, uploadBtn, micBtn, voiceBtn, hearBtn, preview, interim, meter, forgetBtn, file)
  anchor.insertAdjacentElement('afterend', bar)
  scope.add(() => bar.remove())

  const refresh = () => {
    camBtn.textContent = senses.cameraOn ? '📷 Camera off' : '📷 Camera'
    snapBtn.style.display = senses.cameraOn ? '' : 'none'
    micBtn.textContent = senses.listening ? '🔴 Listening' : '🎤 Mic'
    const vid = senses.getPreviewVideo()
    const img = senses.latestImage()
    const kids: HTMLElement[] = []
    if (vid) {
      Object.assign(vid.style, { width: '64px', height: '48px', objectFit: 'cover', borderRadius: '4px', transform: 'scaleX(-1)' })
      kids.push(vid)
    }
    if (img) {
      const t = h('img', { style: { width: '48px', height: '48px', objectFit: 'cover', borderRadius: '4px' } })
      t.src = img.dataUrl
      t.alt = 'What the cast sees'
      kids.push(t)
    }
    setChildren(preview, ...kids)
  }
  const voiceLabel = () => (viewer.getProfile().voice.sampleKey ? '🎙 Re-record voice' : '🎙 Voice sample')
  const renderMeter = () => {
    const p = viewer.getProfile()
    if (!voiceBtn.disabled) voiceBtn.textContent = voiceLabel()
    hearBtn.style.display = p.voice.pitchHz ? '' : 'none'
    meter.textContent = `🪞 Uno Secundo ${profileCompleteness(p)}%${p.name ? ` · ${p.name}` : ''}`
  }
  scope.add(senses.onStateChange(refresh))
  scope.add(viewer.onProfileChange(renderMeter))
  void viewer.whenReady().then(renderMeter)

  const sendLine = (text: string) => {
    userInput.value = text
    sendBtn.click()
  }

  scope.add(senses.onImage((img) => {
    refresh()
    const director = getDirector()
    if (!director?.isSceneRunning()) {
      onStatus('📷 Got it — start a scene (try Uno Secundo) and the cast will react.', '#c56cf0')
      return
    }
    const vibe = viewer.getProfile().appearance.vibe
    sendLine(`${PHOTO_LINE_PREFIX} [The audience member shows the cast a ${img.source === 'webcam' ? 'live snapshot' : 'photo'} of themselves${vibe ? ` — ${vibe}` : ''}. React to it!]`)
  }))

  scope.add(senses.onSpeech(({ text, final }) => {
    // Without headphones the mic hears the TTS; drop what it "hears" while the cast talks.
    if (isCastSpeaking?.()) { interim.textContent = ''; return }
    if (!final) { interim.textContent = `“${text}…”`; return }
    interim.textContent = ''
    sendLine(text)
  }))

  scope.listen(camBtn, 'click', () => {
    if (senses.cameraOn) { senses.stopCamera(); return }
    senses.startCamera().catch((e: unknown) => onStatus(`Camera unavailable: ${e instanceof Error ? e.message : String(e)}`, '#ff6b6b'))
  })
  scope.listen(snapBtn, 'click', () => {
    if (!senses.snapshot()) onStatus('Camera is still warming up — try again in a second.', '#888')
  })
  scope.listen(uploadBtn, 'click', () => file.click())
  scope.listen(file, 'change', () => {
    const f = file.files?.[0]
    file.value = ''
    if (f) senses.loadImageFile(f).catch((e: unknown) => onStatus(String(e instanceof Error ? e.message : e), '#ff6b6b'))
  })
  scope.listen(micBtn, 'click', () => {
    if (senses.listening) senses.stopListening()
    else if (!senses.startListening()) onStatus('Speech recognition is not supported in this browser.', '#ff6b6b')
  })
  scope.listen(voiceBtn, 'click', () => {
    // The sample must be the viewer's voice, not the cast's.
    if (isCastSpeaking?.()) { onStatus('🎙 Wait until the cast stops talking, then record.', '#888'); return }
    voiceBtn.disabled = true
    hearBtn.disabled = true
    voiceBtn.textContent = '🔴 Recording 5 s…'
    viewer.captureVoice(VOICE_SAMPLE_MS)
      .then((v) => onStatus(v ? '🎙 Got your voice. Press ▶ to hear your double, or record again.' : '🎙 Could not hear a clear voice — try again closer to the mic.', '#c56cf0'))
      .catch((e: unknown) => onStatus(`Voice sample failed: ${e instanceof Error ? e.message : String(e)}`, '#ff6b6b'))
      .finally(() => { voiceBtn.disabled = false; hearBtn.disabled = false; renderMeter() })
  })
  scope.listen(hearBtn, 'click', () => {
    if (isCastSpeaking?.()) { onStatus('▶ Wait until the cast stops talking.', '#888'); return }
    const release = viewer.doubleVoice.hold()
    hearBtn.disabled = true
    hearBtn.textContent = '⏳ Preparing…'
    viewer.doubleVoice.ready()
      .then(() => speakAsDouble(PREVIEW_LINE))
      .catch((e: unknown) => onStatus(`Voice preview failed: ${e instanceof Error ? e.message : String(e)}`, '#ff6b6b'))
      .finally(() => { release(); hearBtn.disabled = false; hearBtn.textContent = '▶ Hear it' })
  })
  scope.listen(forgetBtn, 'click', () => {
    void viewer.forget().then(() => onStatus('🗑 Uno Secundo profile deleted from this browser.', '#888'))
  })

  refresh()
}
