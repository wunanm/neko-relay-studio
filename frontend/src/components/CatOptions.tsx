// Compatibility for callers still using native options.
import { useCatModels } from '../services/useCatModels';
export function CatOptions({ enabled, port = 0 }: { enabled?: boolean; port?: number }) {
  const cats = useCatModels(!!enabled, port);
  return (
    <>
      {cats?.map((c) => (
        <option key={c.id} value={c.id}>
          {c.label}
        </option>
      ))}
    </>
  );
}
