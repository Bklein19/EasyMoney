import { Search, SlidersHorizontal, X } from 'lucide-react';
import FilterMenu from '../shared/FilterMenu';
import type { ChangeEvent, Dispatch, KeyboardEvent, SetStateAction } from 'react';
import { useCategories } from '../../hooks/useCategories';
import { useAccounts } from '../../hooks/useAccounts';
import GroupedCategorySelect, { isUncategorized } from '../shared/GroupedCategorySelect';
import { SidebarAccountList } from '../layout/SidebarContext';

export interface TransactionFilterState {
  searchQuery?: string;
  accountIds?: number[];
  categoryId?: string;
  accountKind?: string;
  flowType?: string;
  startDate?: string;
  endDate?: string;
  sortBy?: string;
}

interface TransactionFiltersProps {
  filters: TransactionFilterState;
  setFilters: Dispatch<SetStateAction<TransactionFilterState>>;
}

const kinds: Record<string, string> = { bank: 'Bank / cash accounts', credit: 'Credit cards' };
const flows: Record<string, string> = {
  expense: 'Spending',
  income: 'Income',
  investment: 'Investments',
  card_payment: 'Card payments',
  internal_transfer: 'Internal transfers',
  transfer: 'Transfers',
};
const sorts: Record<string, string> = {
  date_desc: 'Newest first',
  date_asc: 'Oldest first',
  description_asc: 'Description A–Z',
  description_desc: 'Description Z–A',
  category_asc: 'Category A–Z',
  category_desc: 'Category Z–A',
  account_asc: 'Account A–Z',
  account_desc: 'Account Z–A',
  amount_desc: 'Highest amount',
  amount_asc: 'Lowest amount',
  absolute_desc: 'Largest dollar amount',
  absolute_asc: 'Smallest dollar amount',
};
const options = (labels: Record<string, string>) =>
  Object.entries(labels).map(([value, label]) => (
    <option key={value} value={value}>
      {label}
    </option>
  ));
export default function TransactionFilters({ filters, setFilters }: TransactionFiltersProps) {
  const { categories } = useCategories();
  const { accounts } = useAccounts();
  const active = [
    {
      key: 'accountIds',
      label:
        filters.accountIds &&
        (filters.accountIds.length === 1
          ? (accounts.find((a) => a.id === filters.accountIds?.[0])?.name ?? '1 account')
          : filters.accountIds.length + ' accounts'),
    },
    { key: 'accountKind', label: kinds[filters.accountKind ?? ''] },
    { key: 'flowType', label: flows[filters.flowType ?? ''] },
    { key: 'startDate', label: filters.startDate && 'From ' + filters.startDate },
    { key: 'endDate', label: filters.endDate && 'Through ' + filters.endDate },
    { key: 'sortBy', label: filters.sortBy !== 'date_desc' && sorts[filters.sortBy ?? ''] },
  ].filter((item) => item.label);
  const handleChange = (e: ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
    const { name, value } = e.target;
    setFilterValue(name, value);
  };

  const setFilterValue = (name: string, value: string) => {
    setFilters((prev) => ({
      ...prev,
      [name]: value === '' ? undefined : value,
    }));
  };

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
  };

  return (
    <>
      <div className="filters-container">
        <div className="transaction-search-control">
          <Search size={16} aria-hidden="true" />
          <input
            aria-label="Search transactions"
            type="search"
            name="searchQuery"
            placeholder="Search transactions…"
            className="filter-input"
            value={filters.searchQuery || ''}
            onChange={handleChange}
            onKeyDown={handleSearchKeyDown}
            autoComplete="off"
            enterKeyHint="search"
          />
        </div>

        <SidebarAccountList
          accounts={accounts}
          value={filters.accountIds}
          onChange={(accountIds) => setFilters((prev) => ({ ...prev, accountIds }))}
        />

        <GroupedCategorySelect
          aria-label="Filter by category"
          name="categoryId"
          className="filter-input"
          value={filters.categoryId || ''}
          categories={categories.filter((category) => !isUncategorized(category))}
          leadingOptions={[
            { value: '', label: 'All Categories' },
            { value: 'uncategorized', label: 'Uncategorized' },
          ]}
          onChange={(value) => setFilterValue('categoryId', value)}
        />

        <FilterMenu
          className="transaction-filter-more"
          label={
            <>
              <SlidersHorizontal size={15} /> Filters
            </>
          }
        >
          <div className="transaction-filter-more__panel">
            <label>
              Account type
              <select
                name="accountKind"
                className="filter-input"
                value={filters.accountKind ?? ''}
                onChange={handleChange}
              >
                <option value="">All types</option>
                {options(kinds)}
              </select>
            </label>
            <label>
              Activity
              <select
                name="flowType"
                className="filter-input"
                value={filters.flowType ?? ''}
                onChange={handleChange}
              >
                <option value="">All activity</option>
                {options(flows)}
              </select>
            </label>
            <label>
              From
              <input
                type="date"
                name="startDate"
                max={filters.endDate}
                className="filter-input"
                value={filters.startDate ?? ''}
                onChange={handleChange}
              />
            </label>
            <label>
              Through
              <input
                type="date"
                name="endDate"
                min={filters.startDate}
                className="filter-input"
                value={filters.endDate ?? ''}
                onChange={handleChange}
              />
            </label>
            <label className="filter-sort">
              Sort by
              <select
                name="sortBy"
                className="filter-input"
                value={filters.sortBy ?? 'date_desc'}
                onChange={handleChange}
              >
                {options(sorts)}
              </select>
            </label>
            {filters.startDate && filters.endDate && filters.startDate > filters.endDate && (
              <span role="alert">End date must be on or after the start date.</span>
            )}
          </div>
        </FilterMenu>
      </div>
      {(active.length > 0 || filters.searchQuery || filters.categoryId) && (
        <div className="transaction-applied" aria-label="Active filters">
          {active.map(({ key, label }) => (
            <button
              className="btn btn--secondary btn--sm"
              key={key}
              aria-label={'Remove ' + label}
              onClick={() => setFilters((old) => ({ ...old, [key]: undefined }))}
            >
              {label}
              <X size={13} />
            </button>
          ))}
          <button className="btn btn--ghost btn--sm" onClick={() => setFilters({})}>
            Clear all
          </button>
        </div>
      )}
    </>
  );
}
