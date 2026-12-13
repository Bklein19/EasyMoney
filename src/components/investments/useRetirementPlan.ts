import { useEffect, useRef, useState } from 'react';
import type { Planner } from '../../../server/app/retirement';
import { trpcClient } from '../../api/trpc';

// A remount must see the final slider position even if we left during a save.
let writes = Promise.resolve();
export function useRetirementPlan() {
  const [plan, setPlan] = useState<Planner>();
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const revision = useRef(0);
  const latest = useRef<Planner | undefined>(undefined);
  const saved = useRef<Planner | undefined>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  function flush() {
    clearTimeout(timer.current);
    const next = latest.current;
    if (!next || next === saved.current) return;
    writes = writes.then(async () => {
      try {
        const result = await trpcClient.reports.saveRetirementPlan.mutate({
          revision: revision.current,
          plan: next,
        });
        revision.current = result.revision;
        saved.current = next;
        if (latest.current === next) {
          setPending(false);
          setError('');
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Unable to save plan.');
        setPending(false);
      }
    });
  }
  useEffect(() => {
    let active = true;
    void writes
      .then(() => trpcClient.reports.retirementPlan.query())
      .then((result) => {
        if (!active) return;
        revision.current = result.revision;
        latest.current = saved.current = result.plan;
        setPlan(result.plan);
      })
      .catch((e) => {
        if (active) setError(String(e.message));
      });
    return () => {
      active = false;
      flush();
    };
  }, []);
  function update(next: Planner) {
    latest.current = next;
    setPlan(next);
    setPending(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(flush, 250);
  }
  return { plan, update, error, pending, retry: flush };
}
