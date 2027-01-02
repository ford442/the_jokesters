/** Decode any recorded format to mono at `sampleRate` (decodeAudioData resamples to the context's rate). */
export async function decodeAudio(sample: Blob, sampleRate: number): Promise<Float32Array> {
  const ctx = new OfflineAudioContext(1, 1, sampleRate)
  return (await ctx.decodeAudioData(await sample.arrayBuffer())).getChannelData(0)
}

/** Resample mono PCM with the browser's own (band-limited) resampler. */
export async function resampleAudio(pcm: Float32Array, from: number, to: number): Promise<Float32Array> {
  if (from === to) return pcm
  const ctx = new OfflineAudioContext(1, Math.ceil((pcm.length * to) / from), to)
  const buffer = ctx.createBuffer(1, pcm.length, from)
  buffer.getChannelData(0).set(pcm)
  const source = ctx.createBufferSource()
  source.buffer = buffer
  source.connect(ctx.destination)
  source.start()
  return (await ctx.startRendering()).getChannelData(0)
}
