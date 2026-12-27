import type { ModelFormat } from '../protocol';
import { analyse, MAX_ANALYSED_TRIANGLES } from './analysis';
import { ModelData, ModelError, ProgressFn, WorkerRequest, WorkerResponse } from './types';

const post = (message: WorkerResponse) => (self as unknown as { postMessage(m: WorkerResponse): void }).postMessage(message);

/** Shows the model as soon as it is parsed, then sends the slower mesh analysis piece by piece. */
export function serve(parsers: Record<ModelFormat, (bytes: Uint8Array, progress: ProgressFn) => ModelData>): void {
  self.onmessage = (event: MessageEvent<WorkerRequest>) => {
    try {
      const model = parsers[event.data.format](event.data.bytes, (label, fraction) => post({ type: 'progress', label, fraction }));
      const meshes = model.geometries.map((g) => g.original ?? g.positions);
      post({ type: 'model', model });
      meshes.forEach((mesh, geometry) => {
        const tooLarge = mesh.length / 9 > MAX_ANALYSED_TRIANGLES;
        post({ type: 'analysis', geometry, result: tooLarge ? null : analyse(mesh) });
      });
      post({ type: 'done' });
    } catch (e) {
      if (e instanceof ModelError) post({ type: 'error', message: e.message, hint: e.hint, thumbnail: e.thumbnail });
      else {
        const text = e instanceof Error ? e.message : String(e);
        const memory = e instanceof RangeError || /allocation|memory|invalid array length/i.test(text);
        post({
          type: 'error',
          message: memory ? 'This model is too large to show' : 'This model could not be read',
          hint: memory ? 'There is not enough memory to unpack it.' : text,
        });
      }
    }
  };
}
