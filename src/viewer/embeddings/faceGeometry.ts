/**
 * Pure pre/post-processing around YuNet (detector) and SFace (recognizer), following OpenCV's
 * FaceDetectorYN / FaceRecognizerSF so the published models see the input they were trained on.
 */

/** YuNet's fixed square input; its outputs are per cell of a grid at each stride. */
export const DETECTOR_SIZE = 640
export const DETECTOR_STRIDES = [8, 16, 32] as const
/** SFace's aligned input edge. */
export const FACE_SIZE = 112

const MIN_SCORE = 0.7
/** Where the five landmarks must land in the aligned face (eye, eye, nose, mouth corner ×2). */
const LANDMARK_TARGET = [38.2946, 51.6963, 73.5318, 51.5014, 56.0252, 71.7366, 41.5493, 92.3655, 70.7299, 92.2041]

export interface RgbaImage {
  data: Uint8ClampedArray
  width: number
  height: number
}

export interface DetectedFace {
  x: number
  y: number
  w: number
  h: number
  score: number
  /** Five x,y pairs in image pixels. */
  landmarks: number[]
}

/** RGBA → planar BGR 0–255, the layout YuNet expects. */
export function detectorInput({ data, width, height }: RgbaImage): Float32Array {
  const n = width * height
  const out = new Float32Array(3 * n)
  for (let i = 0; i < n; i++) {
    out[i] = data[4 * i + 2]
    out[n + i] = data[4 * i + 1]
    out[2 * n + i] = data[4 * i]
  }
  return out
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v))

function iou(a: DetectedFace, b: DetectedFace): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
  if (w <= 0 || h <= 0) return 0
  return (w * h) / (a.w * a.h + b.w * b.h - w * h)
}

/**
 * The most prominent face in YuNet's raw outputs (`cls_8`, `obj_8`, `bbox_8`, `kps_8`, …), i.e. the
 * viewer rather than whoever is behind them. Null when nobody is clearly visible.
 */
export function pickMainFace(out: Record<string, Float32Array>): DetectedFace | null {
  const faces: DetectedFace[] = []
  for (const stride of DETECTOR_STRIDES) {
    const cols = DETECTOR_SIZE / stride
    const [cls, obj, box, kps] = ['cls', 'obj', 'bbox', 'kps'].map((k) => out[`${k}_${stride}`])
    for (let i = 0; i < cols * cols; i++) {
      const score = Math.sqrt(clamp01(cls[i]) * clamp01(obj[i]))
      if (score < MIN_SCORE) continue
      const col = i % cols
      const row = Math.floor(i / cols)
      const w = Math.exp(box[4 * i + 2]) * stride
      const h = Math.exp(box[4 * i + 3]) * stride
      const landmarks: number[] = []
      for (let k = 0; k < 10; k += 2) {
        landmarks.push((kps[10 * i + k] + col) * stride, (kps[10 * i + k + 1] + row) * stride)
      }
      faces.push({ x: (col + box[4 * i]) * stride - w / 2, y: (row + box[4 * i + 1]) * stride - h / 2, w, h, score, landmarks })
    }
  }
  if (!faces.length) return null
  // Neighbouring cells all report the same face: size picks the person, score picks the cell.
  const largest = faces.reduce((a, b) => (b.w * b.h > a.w * a.h ? b : a))
  return faces.filter((f) => iou(f, largest) > 0.3).reduce((a, b) => (b.score > a.score ? b : a))
}

/**
 * Rotate/scale/shift the face so its landmarks sit where SFace expects them (least-squares
 * similarity transform, bilinear sampling). Returns planar RGB 0–255, 3 × 112 × 112.
 */
export function alignFace(img: RgbaImage, landmarks: readonly number[]): Float32Array {
  const mean = (v: readonly number[], off: number) => (v[off] + v[off + 2] + v[off + 4] + v[off + 6] + v[off + 8]) / 5
  const sx = mean(landmarks, 0)
  const sy = mean(landmarks, 1)
  const tx = mean(LANDMARK_TARGET, 0)
  const ty = mean(LANDMARK_TARGET, 1)
  // Solve directly for the inverse map (aligned → source), which is what sampling needs; the
  // forward fit is inverted rather than refitted so the result matches OpenCV's.
  let dot = 0
  let cross = 0
  let norm = 0
  for (let k = 0; k < 10; k += 2) {
    const x = landmarks[k] - sx
    const y = landmarks[k + 1] - sy
    const u = LANDMARK_TARGET[k] - tx
    const v = LANDMARK_TARGET[k + 1] - ty
    dot += x * u + y * v
    cross += x * v - y * u
    norm += x * x + y * y
  }
  const det = (dot * dot + cross * cross) / norm
  const a = dot / det
  const b = cross / det

  const n = FACE_SIZE * FACE_SIZE
  const out = new Float32Array(3 * n)
  const at = (px: number, py: number, c: number) =>
    px < 0 || py < 0 || px >= img.width || py >= img.height ? 0 : img.data[4 * (py * img.width + px) + c]
  for (let v = 0; v < FACE_SIZE; v++) {
    for (let u = 0; u < FACE_SIZE; u++) {
      const x = a * (u - tx) + b * (v - ty) + sx
      const y = -b * (u - tx) + a * (v - ty) + sy
      const x0 = Math.floor(x)
      const y0 = Math.floor(y)
      const fx = x - x0
      const fy = y - y0
      for (let c = 0; c < 3; c++) {
        const top = at(x0, y0, c) * (1 - fx) + at(x0 + 1, y0, c) * fx
        const bottom = at(x0, y0 + 1, c) * (1 - fx) + at(x0 + 1, y0 + 1, c) * fx
        out[c * n + v * FACE_SIZE + u] = top * (1 - fy) + bottom * fy
      }
    }
  }
  return out
}
