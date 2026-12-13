import { useDeferredValue, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { trpc, trpcClient, queryClient } from '../../api/trpc';
import { formatCurrency } from '../../utils/formatters';
import { categoryWorkspaceView } from './workspaceNavigation';
import CategoriesPage from './CategoriesPage';
import TransactionReviewPage from '../transactions/TransactionReviewPage';
import ReviewedTransactions, {
  useReviewedCategories,
  CategoryChangeFeedback,
} from '../transactions/ReviewedTransactions';
import TransactionDetails from '../transactions/TransactionDetails';
import MerchantReviewRow from './MerchantReviewRow';
import './CategoriesWorkspace.css';

type Changes = ReturnType<typeof useReviewedCategories>;

function PageControls({
  offset,
  hasMore,
  onOffset,
}: {
  offset: number;
  hasMore?: boolean;
  onOffset: (offset: number) => void;
}) {
  return (
    <div className="category-workspace__pagination">
      <button
        type="button"
        className="btn btn--ghost btn--sm"
        disabled={offset === 0}
        onClick={() => onOffset(Math.max(0, offset - 50))}
      >
        Previous
      </button>
      <span>Page {Math.floor(offset / 50) + 1}</span>
      <button
        type="button"
        className="btn btn--ghost btn--sm"
        disabled={!hasMore}
        onClick={() => onOffset(offset + 50)}
      >
        Next
      </button>
    </div>
  );
}

function ReviewWorkspace({
  changes,
  onInspect,
}: {
  changes: Changes;
  onInspect: (id: string) => void;
}) {
  const [params, setParams] = useSearchParams();
  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search);
  const reason = params.get('filter');
  const status = reason === 'kept' ? 'kept' : 'open';
  const filter =
    reason === 'uncategorized' || reason === 'conflict' || reason === 'movement'
      ? reason
      : undefined;
  const showAi = params.get('mode') === 'ai';
  const [opened, setOpened] = useState(showAi);
  const toggleAi = () => {
    const next = new URLSearchParams(params);
    if (showAi) next.delete('mode');
    else {
      next.set('mode', 'ai');
      setOpened(true);
    }
    setParams(next);
  };
  const [offset, setOffset] = useState(0);
  const queue = useQuery(
    trpc.categories.merchantQueue.queryOptions(
      { search: deferredSearch, status, offset, ...(filter ? { filter } : {}) },
      {
        refetchInterval: (query) =>
          query.state.data?.groups.some((group) =>
            ['queued', 'running'].includes(group.recommendation?.status),
          )
            ? 2000
            : false,
      },
    ),
  );
  const counts = queue.data?.counts;
  const count = (n?: number) => (n === undefined ? '' : ' (' + n.toLocaleString() + ')');
  const recommendations = useMutation({
    mutationFn: (groupIds: string[]) =>
      trpcClient.categories.recommendMerchants.mutate({ groupIds }),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: trpc.categories.merchantQueue.queryKey() }),
  });
  const recommendationIds = JSON.stringify(
    queue.data?.groups
      .filter((group) => group.recommendation?.status === 'idle')
      .map((group) => group.id) ?? [],
  );
  const { mutate: recommend } = recommendations;
  useEffect(() => {
    const ids: string[] = JSON.parse(recommendationIds);
    if (ids.length) recommend(ids);
  }, [recommendationIds, recommend]);
  const categories = useQuery(trpc.categories.list.queryOptions());
  return (
    <>
      <div className="category-workspace__review-toolbar">
        <strong>
          {queue.data?.totalCount?.toLocaleString() ?? '…'}{' '}
          {queue.data?.totalCount === 1 ? 'merchant' : 'merchants'}{' '}
          {status === 'kept' ? 'reviewed' : 'to review'}
        </strong>
        <button
          className="btn btn--secondary btn--sm"
          aria-expanded={showAi}
          aria-controls="batch-suggestions"
          onClick={toggleAi}
        >
          {showAi ? 'Hide batch suggestions' : 'Get AI suggestions in bulk'}
        </button>
      </div>
      <section id="batch-suggestions" hidden={!showAi} aria-label="Batch suggestions">
        {(showAi || opened) && <TransactionReviewPage embedded />}
      </section>
      <div className="merchant-review-filters">
        <input
          className="input input--sm"
          aria-label="Find a merchant or account"
          placeholder="Find a merchant or account…"
          value={search}
          onChange={(event) => {
            setSearch(event.target.value);
            setOffset(0);
          }}
        />
        <select
          className="input input--sm"
          aria-label="Review filter"
          value={filter ?? status}
          onChange={(event) => {
            const next = new URLSearchParams(params);
            const value = event.target.value;
            if (value === 'open') next.delete('filter');
            else next.set('filter', value);
            setParams(next);
            setOffset(0);
          }}
        >
          <option value="open">All decisions{status === 'open' && count(counts?.all)}</option>
          <option value="uncategorized">
            Uncategorized{status === 'open' && count(counts?.uncategorized)}
          </option>
          <option value="conflict">
            Conflicting categories{status === 'open' && count(counts?.conflict)}
          </option>
          <option value="movement">
            Possible transfers{status === 'open' && count(counts?.movement)}
          </option>
          <option value="kept">Reviewed</option>
        </select>
      </div>
      {(queue.error || categories.error) && (
        <p role="alert">{queue.error?.message || categories.error?.message}</p>
      )}
      {recommendations.error && (
        <p role="alert">
          Could not request recommendations.{' '}
          <button
            className="btn btn--ghost btn--sm"
            onClick={() => recommend(JSON.parse(recommendationIds))}
          >
            Retry
          </button>
        </p>
      )}
      {queue.isPending && <p role="status">Loading merchant reviews…</p>}
      <section className="merchant-review-list" aria-label="Merchant category reviews">
        {queue.data?.groups.map((group) => (
          <MerchantReviewRow
            key={`${group.id}:${group.kept}`}
            group={group}
            categories={(categories.data?.categories ?? []).filter(
              (category) => category.name.toLowerCase() !== 'uncategorized',
            )}
            changes={changes}
            onInspect={onInspect}
          />
        ))}
        {queue.data?.totalCount === 0 && (
          <p className="category-workspace__empty">
            {search || filter || status === 'kept'
              ? 'No matching category reviews.'
              : 'All caught up. No category decisions left.'}
          </p>
        )}
      </section>
      {queue.data && (offset > 0 || queue.data.hasMore) && (
        <div className="category-workspace__pagination">
          <button
            className="btn btn--ghost btn--sm"
            disabled={offset === 0}
            onClick={() => setOffset(Math.max(0, offset - 25))}
          >
            Previous
          </button>
          <span>Page {Math.floor(offset / 25) + 1}</span>
          <button
            className="btn btn--ghost btn--sm"
            disabled={!queue.data.hasMore}
            onClick={() => setOffset(offset + 25)}
          >
            Next
          </button>
        </div>
      )}
    </>
  );
}

function CategoryBrowser({
  changes,
  onInspect,
}: {
  changes: Changes;
  onInspect: (id: string) => void;
}) {
  const [params] = useSearchParams();
  const [chosenCategoryId, setChosenCategoryId] = useState<number | null | undefined>();
  const [search, setSearch] = useState('');
  const [transactionSearch, setTransactionSearch] = useState('');
  const deferredSearch = useDeferredValue(transactionSearch);
  const [offset, setOffset] = useState(0);
  const browse = useQuery(trpc.categories.browse.queryOptions());
  const categories = browse.data?.categories ?? [];
  const groupFilter = params.get('group');
  const visible = categories.filter(
    (category) =>
      (!groupFilter || category.categoryGroup === groupFilter) &&
      (!search || category.path.toLowerCase().includes(search.toLowerCase())),
  );
  const selected = visible.find((category) => category.id === chosenCategoryId) ?? visible[0];
  const selectedId = selected?.id ?? null;
  const transactions = useQuery(
    trpc.categories.browseTransactions.queryOptions(
      {
        categoryId: selectedId,
        search: deferredSearch,
        offset,
      },
      { enabled: Boolean(selected) },
    ),
  );
  return (
    <>
      <div className="category-workspace__review-toolbar">
        <div>
          <h2>Browse categories</h2>
          <p>
            Parent categories include their children. Amounts add up all activity across active
            accounts, regardless of direction.
          </p>
        </div>
      </div>
      <div className="category-workspace__layout">
        <aside className="category-workspace__queue" aria-label="Category hierarchy">
          <input
            className="input input--sm"
            aria-label="Find a category"
            placeholder="Find a category…"
            value={search}
            onChange={(event) => {
              setSearch(event.target.value);
              setOffset(0);
            }}
          />
          {browse.isPending && <p role="status">Loading categories…</p>}
          {visible.map((category) => (
            <button
              type="button"
              key={category.id ?? 'uncategorized'}
              className="category-workspace__queue-item"
              aria-pressed={category.id === selectedId}
              style={{ paddingLeft: 12 + category.depth * 14 }}
              onClick={() => {
                setChosenCategoryId(category.id);
                setOffset(0);
                setTransactionSearch('');
              }}
            >
              <strong>{category.name}</strong>
              <span>
                {category.transactionCount.toLocaleString()} transactions ·{' '}
                {category.merchantCount.toLocaleString()} merchants
              </span>
              <span>{formatCurrency(category.activityCents / 100)} in activity</span>
            </button>
          ))}
          {!browse.isPending && !visible.length && <p>No matching categories.</p>}
        </aside>
        <section className="category-workspace__detail" aria-label="Category transactions">
          <h3>{selected?.path ?? 'Uncategorized'}</h3>
          <p className="category-workspace__hint">
            {selected?.transactionCount.toLocaleString() ?? 0} transactions ·{' '}
            {formatCurrency((selected?.activityCents ?? 0) / 100)} in activity
          </p>
          <input
            className="input input--sm"
            aria-label="Search category transactions"
            placeholder="Find a merchant, description, amount, or note…"
            value={transactionSearch}
            onChange={(event) => {
              setTransactionSearch(event.target.value);
              setOffset(0);
            }}
          />
          {(browse.error || transactions.error) && (
            <p role="alert">{browse.error?.message || transactions.error?.message}</p>
          )}
          {!selected ? (
            <p>Choose a category to see its transactions.</p>
          ) : transactions.isPending ? (
            <p role="status">Loading transactions…</p>
          ) : (
            <ReviewedTransactions
              key={`${selectedId}:${offset}:${deferredSearch}`}
              transactions={transactions.data?.transactions ?? []}
              selectVisibleOnly
              label="Browse category corrections"
              onInspect={onInspect}
              changes={changes}
              showContext
            />
          )}
          {!transactions.isPending && !transactions.data?.totalCount && (
            <p>No transactions match this category and search.</p>
          )}
          <PageControls offset={offset} hasMore={transactions.data?.hasMore} onOffset={setOffset} />
        </section>
      </div>
    </>
  );
}

export default function CategoriesWorkspace() {
  const [params, setParams] = useSearchParams();
  const view = categoryWorkspaceView(params);
  const changes = useReviewedCategories();
  const [inspectedId, setInspectedId] = useState<string | null>(null);
  return (
    <div className="page category-workspace">
      <header className="page__header">
        <div>
          <h1 className="page__title">Categories</h1>
        </div>
      </header>
      <nav className="category-workspace__tabs" aria-label="Categories views">
        {(
          [
            ['review', 'Review inbox'],
            ['browse', 'Browse'],
            ['manage', 'Manage categories'],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            aria-current={view === key ? 'page' : undefined}
            onClick={() => setParams({ view: key })}
          >
            {label}
          </button>
        ))}
      </nav>
      <CategoryChangeFeedback state={changes} />
      {view === 'manage' ? (
        <CategoriesPage embedded />
      ) : view === 'browse' ? (
        <CategoryBrowser key={params.get('group')} changes={changes} onInspect={setInspectedId} />
      ) : (
        <ReviewWorkspace changes={changes} onInspect={setInspectedId} />
      )}
      {inspectedId && (
        <TransactionDetails
          ledgerTransactionId={inspectedId}
          onClose={() => setInspectedId(null)}
        />
      )}
    </div>
  );
}
