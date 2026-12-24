import { useState, useEffect } from 'react';
import { relayApi } from './api';
import type { Row } from './models';
const catPending = new Map<number, Promise<Row[]>>();

function fetchCachedCatModels(port: number): Promise<Row[]> {
  const inflight = catPending.get(port);
  if (inflight) return inflight;
  const req = relayApi
    .catModels(port)
    .finally(() => {
      catPending.delete(port);
    });
  catPending.set(port, req);
  return req;
}

export function useCatModels(enabled: boolean, port: number) {
  const [cats, setCats] = useState<Row[] | null>(null);
  useEffect(() => {
    if (!enabled) {
      setCats(null);
      return;
    }
    let active = true;
    setCats(null);
    const timer = window.setTimeout(() => {
      fetchCachedCatModels(port)
        .then((data) => {
          if (active) setCats(data);
        })
        .catch(() => {
          if (active) setCats([]);
        });
    }, 120);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [enabled, port]);

  return enabled ? cats : null;
}
