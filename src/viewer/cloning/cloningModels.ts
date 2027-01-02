/**
 * OpenVoice V2 tone converter (MIT, int8 ONNX), served from `VPS_STORAGE_URL/voice-clone/`. Why
 * this model: docs/VOICE_CLONING_SPIKE.md. The host caches weights as immutable, so a new version
 * needs a new file name — and a new source, which makes stored voice prints get recomputed.
 */
import { VPS_STORAGE_URL } from '../../utils/vpsStorageUrl'

const BASE = `${VPS_STORAGE_URL}/voice-clone`

/** Spectrogram of someone speaking → their 256-d voice print. */
export const VOICE_PRINT_MODEL_URL = `${BASE}/openvoice_v2_ref_encoder_int8.onnx`
/** Spectrogram + source and target voice prints → the same words in the target voice. */
export const VOICE_CONVERTER_URL = `${BASE}/openvoice_v2_converter_int8.onnx`

/** `TensorRef.name` and store key of the viewer's voice print. */
export const VOICE_PRINT = 'voice_clone_print'
export const VOICE_PRINT_SOURCE = 'moonbox-dev/OpenVoiceV2-ONNX@1be2e31-int8'
export const VOICE_PRINT_DIM = 256

export const CLONE_SAMPLE_RATE = 22050
/** One thread converts slower than real time, and more than four hardly help. */
export const CLONE_MIN_THREADS = 2
export const CLONE_MAX_THREADS = 4
