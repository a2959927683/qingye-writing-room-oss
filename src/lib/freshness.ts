import { useCallback, useRef } from "react";

export interface Freshness {

  begin: () => number;

  current: () => number;

  isStale: (token: number) => boolean;
}

export function useFreshness(): Freshness {
  const roundRef = useRef(0);
  const begin = useCallback(() => {
    roundRef.current += 1;
    return roundRef.current;
  }, []);
  const current = useCallback(() => roundRef.current, []);
  const isStale = useCallback((token: number) => token !== roundRef.current, []);
  return { begin, current, isStale };
}
