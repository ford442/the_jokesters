import type { Scope } from '../utils/lifecycle'

export type StageRecoveryState = 'ready' | 'hidden' | 'context-lost'

/** Keeps loss/visibility independent: restoring a hidden canvas must not resume rendering. */
export class StageRecovery {
  private contextLost = false
  private state: StageRecoveryState
  private epoch = 0

  constructor(
    scope: Scope,
    canvas: EventTarget,
    private readonly page: Pick<Document, 'hidden'> & EventTarget,
    private readonly onChange: (state: StageRecoveryState) => void = () => {},
  ) {
    this.state = page.hidden ? 'hidden' : 'ready'
    scope.listen<Event>(canvas, 'webglcontextlost', (event) => {
      event.preventDefault()
      this.contextLost = true
      this.update()
    })
    scope.listen(canvas, 'webglcontextrestored', () => {
      this.contextLost = false
      this.update()
    })
    scope.listen(page, 'visibilitychange', () => this.update())
  }

  get paused(): boolean {
    return this.state !== 'ready'
  }

  /** A pending synthesis must not cross a hide/loss → resume boundary. */
  capturePlaybackGuard(): () => boolean {
    const epoch = this.epoch
    return () => !this.paused && epoch === this.epoch
  }

  invalidatePlayback(): void {
    this.epoch++
  }

  private update(): void {
    const next = this.contextLost ? 'context-lost' : this.page.hidden ? 'hidden' : 'ready'
    if (next === this.state) return
    this.state = next
    this.invalidatePlayback()
    this.onChange(next)
  }
}
