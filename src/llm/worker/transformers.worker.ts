import { TransformersWorkerRuntime } from './transformersWorkerRuntime'
import type { TransformersWorkerRequest, TransformersWorkerResponse } from './transformersWorkerProtocol'

const runtime = new TransformersWorkerRuntime((response: TransformersWorkerResponse) => self.postMessage(response))
self.onmessage = (event: MessageEvent<TransformersWorkerRequest>) => {
  void runtime.handle(event.data)
}
