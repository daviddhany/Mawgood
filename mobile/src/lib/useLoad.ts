import { useFocusEffect } from 'expo-router';
import { useCallback, useState } from 'react';

/** Loads data whenever the screen gains focus, with loading / error / reload state. */
export function useLoad<T>(fn: () => Promise<T>, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const run = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setData(await fn());
    } catch (e) {
      setError(e);
    } finally {
      setLoading(false);
    }
  }, deps);
  useFocusEffect(
    useCallback(() => {
      run();
    }, [run]),
  );
  return { data, error, loading, reload: run };
}
