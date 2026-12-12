import { expect, mock, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TransactionFilterState } from './TransactionFilters';
mock.module('electrobun/view', () => ({ Electroview: class {} }));
const { default: TransactionFilters } = await import('./TransactionFilters');

function render(filters: TransactionFilterState) {
  const client = new QueryClient();
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <TransactionFilters filters={filters} setFilters={() => {}} />
      </QueryClientProvider>,
    );
  } finally {
    client.clear();
  }
}

test('filters remain visible and removable outside the closed menu, including an empty account selection', () => {
  const html = render({
    flowType: 'expense',
    accountIds: [],
    startDate: '2026-10-01',
    sortBy: 'absolute_desc',
  });
  const summary = html.slice(html.indexOf('</details>'));
  for (const label of ['Spending', '0 accounts', 'From 2026-10-01', 'Largest dollar amount']) {
    expect(summary).toContain('aria-label="Remove ' + label + '"');
  }
  expect(summary).toContain('Clear all');
});
test('search alone can be cleared, while default sorting leaves the toolbar uncluttered', () => {
  expect(render({ sortBy: 'date_desc' })).not.toContain('Clear all');
  expect(render({ searchQuery: 'Market' })).toContain('Clear all');
});
