import type { ChatMessage, GenerationOptions, GenerationUsage, InitProgressReport, TransformersEngineConfig } from '../LLMEngine'
import type { TransformersDevice } from '../engineSelection'

/** Callbacks (notably onUsage) must never be sent through structured clone. */
export type TransformersGenerationOptions = Pick<
  GenerationOptions, 'max_tokens' | 'temperature' | 'top_p' | 'repetition_penalty'
>

export type TransformersWorkerRequest =
  | { type: 'initialize'; id: number; config: TransformersEngineConfig; name: string; deviceOverride?: TransformersDevice; mirrorOrigin: string }
  | { type: 'generate'; id: number; messages: ChatMessage[]; options: TransformersGenerationOptions }
  | { type: 'interrupt'; id: number; generationId: number }
  | { type: 'countTokens'; id: number; text: string }
  | { type: 'dispose'; id: number }

export type TransformersWorkerResult =
  | { kind: 'initialized'; device: TransformersDevice }
  | { kind: 'tokens'; count: number }
  | { kind: 'done' }

export type TransformersWorkerResponse =
  | { type: 'result'; id: number; result: TransformersWorkerResult }
  | { type: 'progress'; id: number; report: InitProgressReport }
  | { type: 'chunk'; id: number; text: string }
  | { type: 'usage'; id: number; usage: GenerationUsage }
  | { type: 'error'; id: number; error: { name: string; message: string; stack?: string } }
