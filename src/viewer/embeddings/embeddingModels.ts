/**
 * Models behind the Uno Secundo embeddings, all served from `VPS_STORAGE_URL/viewer-embeddings/`.
 * The host caches weights as immutable, so a new version needs a new file name.
 *
 * A vector is only comparable with vectors of the same `source` (model id + version): bump the
 * source whenever a model *or its preprocessing* changes, and stored vectors are recomputed.
 */
import { VPS_STORAGE_URL } from '../../utils/vpsStorageUrl'

const BASE = `${VPS_STORAGE_URL}/viewer-embeddings`

/** YuNet (MIT): finds the face and its five landmarks. */
export const FACE_DETECTOR_URL = `${BASE}/face_detection_yunet_2023mar.onnx`
/** SFace (Apache-2.0): identity embedding of an aligned 112×112 face. */
export const FACE_RECOGNIZER_URL = `${BASE}/face_recognition_sface_2021dec_int8.onnx`
/**
 * WeSpeaker ResNet34-LM (CC-BY-4.0): speaker embedding from 80-bin fbank features. fp32 on
 * purpose: the int8 export is 4× smaller but ~6× slower on WASM.
 */
export const SPEAKER_MODEL_URL = `${BASE}/wespeaker_voxceleb_resnet34_lm.onnx`

/** `TensorRef.name`s; also used as the key in the `tensors` object store, one tensor each. */
export const FACE_EMBEDDING = 'face_embedding'
export const VOICE_EMBEDDING = 'voice_embedding'
export const PERSONA_EMBEDDING = 'persona_embedding'

export const FACE_SOURCE = 'opencv/face_recognition_sface@2021dec-int8+yunet@2023mar'
export const VOICE_SOURCE = 'onnx-community/wespeaker-voxceleb-resnet34-LM@6a61a18'

/**
 * Below this cosine similarity two faces are clearly different people. Calibrated on 1,467 LFW
 * pairs: 98.8% of different people fall below it, and 0.95% of same-person pairs do. Looser than
 * SFace's own "same person" cut-off (0.363) because a wrong "who are you?" costs more than a miss.
 */
export const FACE_DIFFERENT_BELOW = 0.3

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) throw new Error(`Embedding size mismatch: ${a.length} vs ${b.length}`)
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0
}
