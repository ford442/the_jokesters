/** Promise-per-request messaging with a module worker; used by the viewer's model workers. */

/** What a worker answers: the result for request `id`, or why it failed. */
export type WorkerReply = { id: number; vector: Float32Array | null } | { id: number; error: string }

export class WorkerRpc<Job extends object> {
  private pending = new Map<number, { resolve: (v: Float32Array | null) => void; reject: (e: Error) => void }>()
  private nextId = 0
  private closed: Error | null = null

  constructor(private readonly worker: Worker, private readonly label: string) {
    worker.onmessage = ({ data }: MessageEvent<WorkerReply>) => {
      const job = this.pending.get(data.id)
      this.pending.delete(data.id)
      if ('error' in data) job?.reject(new Error(data.error))
      else job?.resolve(data.vector)
    }
    worker.onerror = (e) => this.close(new Error(`${label} worker failed: ${e.message || 'could not start'}`))
  }

  request(job: Job): Promise<Float32Array | null> {
    if (this.closed) return Promise.reject(this.closed)
    return new Promise((resolve, reject) => {
      const id = this.nextId++
      this.pending.set(id, { resolve, reject })
      this.worker.postMessage({ ...job, id })
    })
  }

  private close(reason: Error): void {
    this.closed ??= reason
    this.worker.terminate()
    for (const job of this.pending.values()) job.reject(reason)
    this.pending.clear()
  }

  dispose(): void {
    this.close(new Error(`${this.label} worker released`))
  }
}
