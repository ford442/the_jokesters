import { describe, expect, it, vi } from 'vitest'
import { createAudioHelpers } from '../../src/app/chatController'
import type { TtsEngine } from '../../src/audio/AudioEngine'
import type { SpeechQueue } from '../../src/audio/SpeechQueue'
import type { Stage } from '../../src/visuals/Stage'
import { StageRecovery } from '../../src/visuals/stageRecovery'
import { Scope } from '../../src/utils/lifecycle'

describe('speech recovery fencing', () => {
  it.each(['hidden', 'context-lost', 'stop'] as const)('drops synthesis that finishes after %s, even after restoration', async (reason) => {
    const canvas = new EventTarget()
    const page = Object.assign(new EventTarget(), { hidden: false })
    const recovery = new StageRecovery(new Scope(), canvas, page)
    let finish!: (value: { audioData: Float32Array; sampleRate: number; visemes: null }) => void
    const add = vi.fn()
    const queue = {
      add,
      synthesizeOrTakeCached: vi.fn(() => new Promise((resolve) => { finish = resolve })),
    }
    const stage = {
      capturePlaybackGuard: () => recovery.capturePlaybackGuard(),
      setActiveActor: vi.fn(),
      applyPropCues: vi.fn(),
    }
    const { speakAndVisualize } = createAudioHelpers(
      {} as TtsEngine,
      queue as unknown as SpeechQueue,
      stage as unknown as Stage,
      null,
    )
    const speech = speakAndVisualize('A pending joke.', 'comedian')
    expect(queue.synthesizeOrTakeCached).toHaveBeenCalledOnce()
    if (reason === 'hidden') {
      page.hidden = true
      page.dispatchEvent(new Event('visibilitychange'))
      page.hidden = false
      page.dispatchEvent(new Event('visibilitychange'))
    } else if (reason === 'context-lost') {
      canvas.dispatchEvent(new Event('webglcontextlost'))
      canvas.dispatchEvent(new Event('webglcontextrestored'))
    } else {
      recovery.invalidatePlayback()
    }
    finish({ audioData: new Float32Array(2), sampleRate: 44100, visemes: null })
    await speech
    expect(add).not.toHaveBeenCalled()
  })
})
