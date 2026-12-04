import { appConfig, UNIFIED_MODELS } from '../config/models'
import { toVpsMirrorUrl, VPS_STORAGE_URL } from '../utils/vpsStorageUrl'

const modelRoots = new Set<string>()
const modelFiles = new Set<string>()

function addRoot(value: string): void {
  const root = `${value.replace(/\/+$/, '')}/`
  modelRoots.add(root)
  const mirror = toVpsMirrorUrl(root)
  if (mirror) modelRoots.add(mirror)
}

function addFile(value: string | undefined): void {
  if (!value) return
  modelFiles.add(value)
  const mirror = toVpsMirrorUrl(value)
  if (mirror) modelFiles.add(mirror)
}

for (const model of appConfig.model_list) {
  addRoot(model.model)
  addFile(model.model_lib)
}
for (const model of UNIFIED_MODELS) {
  if (model.mlc) {
    addRoot(model.mlc.model_url)
    addFile(model.mlc.model_lib_url)
  }
  if (model.hf_fallback_url) addRoot(model.hf_fallback_url)
  if (model.transformers) {
    const id = model.transformers.model_id
    addRoot(`https://huggingface.co/${id}/resolve/main`)
    addRoot(`${VPS_STORAGE_URL}/transformers/${id}/resolve/main`)
  }
  addFile(model.llamaCpp?.gguf_url)
  addFile(model.llamaCpp?.mmprojUrl)
}

/** Global library caches are shared with other apps; a cache name is not ownership. */
export function isOwnedModelUrl(value: unknown): boolean {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return false
    url.search = ''
    url.hash = ''
    return modelFiles.has(url.href) || [...modelRoots].some((root) => url.href.startsWith(root))
  } catch {
    return false
  }
}
