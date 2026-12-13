import { useState } from 'react';
import type { BudgetPlans } from '../../../server/app/budgetPlans';
import type { BudgetReport } from '../../../server/app/budgetingReport';
import { monthlyTemplate, roundMoney, sumTargets } from '../../../server/app/budgetPeriod';
import { budgetAmounts, budgetPercentages } from '../../../server/app/budgetAllocation';
import { formatCurrency as money } from '../../utils/formatters';
import Modal from '../shared/Modal';

type Template = BudgetPlans['dreamBudget'];
const blank: Template = { globalBudget: 0, categoryPercents: {} };
export default function BudgetTemplates({
  plans,
  update,
  report,
  label,
  apply,
  close,
  initial,
}: {
  plans: BudgetPlans;
  update: (change: (p: BudgetPlans) => BudgetPlans) => void;
  report: BudgetReport;
  label: string;
  apply: (t: Template) => void;
  close: () => void;
  initial: Template;
}) {
  const [source, setSource] = useState('current');
  const [name, setName] = useState(label + ' plan');
  const [limit, setLimit] = useState(initial.globalBudget);
  const [amounts, setAmounts] = useState(() => budgetAmounts(initial));
  const [deleting, setDeleting] = useState(false);
  const [search, setSearch] = useState('');
  const existing = plans.savedBudgets.find((b) => b.id === source);
  const duplicate = plans.savedBudgets.some(
    (b) => b.id !== source && b.name.toLowerCase() === name.trim().toLowerCase(),
  );
  const total = sumTargets(amounts);
  const selectable = report.rows.filter((row) => row.category.id !== 'uncategorized');
  const visible = selectable
    .filter((row) => row.category.name.toLowerCase().includes(search.trim().toLowerCase()))
    .sort((a, b) => a.category.name.localeCompare(b.category.name));
  function select(id: string) {
    const saved = plans.savedBudgets.find((b) => b.id === id);
    const actuals = Object.fromEntries(
      selectable
        .filter((row) => row.actual > 0)
        .map((row) => [String(row.category.id), row.actual]),
    );
    const template =
      saved ??
      (id === 'current'
        ? initial
        : id === 'actuals'
          ? monthlyTemplate(report.summary.expenses, actuals, report.period.scale)
          : id === 'default'
            ? plans.dreamBudget
            : blank);
    setSource(id);
    setSearch('');
    setDeleting(false);
    setName(
      saved?.name ??
        (id === 'blank'
          ? ''
          : id === 'default'
            ? 'Monthly plan'
            : label + (id === 'actuals' ? ' spending' : ' plan')),
    );
    setLimit(template.globalBudget);
    setAmounts(budgetAmounts(template));
  }
  function save(action: 'save' | 'apply' | 'default') {
    const template = { globalBudget: limit, categoryPercents: budgetPercentages(amounts, limit) };
    const saved = {
      ...template,
      name: name.trim(),
      id: existing?.id ?? crypto.randomUUID(),
      updatedAt: new Date().toISOString(),
    };
    update((prev) => ({
      ...prev,
      savedBudgets: existing
        ? prev.savedBudgets.map((b) => (b.id === source ? saved : b))
        : [...prev.savedBudgets, saved],
      dreamBudget: action === 'default' ? template : prev.dreamBudget,
    }));
    if (action === 'apply') apply(template);
    close();
  }
  const disabled = duplicate || !name.trim() || limit <= 0 || deleting;
  const removeDefault = () => {
    update((prev) => ({ ...prev, dreamBudget: blank }));
    close();
  };
  return (
    <Modal
      isOpen
      onClose={close}
      title="Monthly templates"
      maxWidth="720px"
      footer={
        <div className="budget-toolbar">
          <button className="btn btn--ghost btn--sm" onClick={close}>
            Cancel
          </button>
          <button
            className="btn btn--secondary btn--sm"
            disabled={disabled}
            onClick={() => save('save')}
          >
            Save only
          </button>
          <button
            className="btn btn--secondary btn--sm"
            disabled={disabled}
            onClick={() => save('default')}
          >
            Save as default
          </button>
          <button
            className="btn btn--primary btn--sm"
            disabled={disabled}
            onClick={() => save('apply')}
          >
            Save and apply
          </button>
        </div>
      }
    >
      <div className="budget-design">
        <label>
          Start with
          <select
            aria-label="Template source"
            className="input"
            value={source}
            onChange={(e) => select(e.target.value)}
          >
            <option value="current">Current plan</option>
            <option value="blank">Blank template</option>
            <option value="actuals" disabled={!report.summary.expenses}>
              Spending from {label}
            </option>
            {plans.dreamBudget.globalBudget > 0 && <option value="default">Monthly default</option>}
            {plans.savedBudgets.map((b) => (
              <option value={b.id} key={b.id}>
                {b.name}
              </option>
            ))}
          </select>
        </label>
        {existing && (
          <div className="budget-toolbar">
            {deleting ? (
              <>
                <span>Delete this saved template? Applied plans stay in place.</span>
                <button className="btn btn--secondary btn--sm" onClick={() => setDeleting(false)}>
                  Keep
                </button>
                <button
                  className="btn btn--secondary btn--sm"
                  onClick={() => {
                    update((prev) => ({
                      ...prev,
                      savedBudgets: prev.savedBudgets.filter((b) => b.id !== source),
                    }));
                    close();
                  }}
                >
                  Confirm deletion
                </button>
              </>
            ) : (
              <>
                <button
                  className="btn btn--secondary btn--sm"
                  onClick={() => {
                    setSource('blank');
                    setName(existing.name + ' copy');
                  }}
                >
                  Make a copy
                </button>
                <button className="btn btn--ghost btn--sm" onClick={() => setDeleting(true)}>
                  Delete template
                </button>
              </>
            )}
          </div>
        )}
        {source === 'default' && (
          <button className="btn btn--secondary btn--sm" onClick={removeDefault}>
            Stop using monthly default
          </button>
        )}
        <p>
          Apply replaces the plan for {label} with {money(roundMoney(limit * report.period.scale))}.
          A default fills in months without their own limits or targets.
        </p>
        {source === 'actuals' && (
          <p>Based on recorded spending. Uncategorized amounts stay unassigned.</p>
        )}
        <div className="budget-actions">
          <label>
            Template name
            <input
              className="input"
              value={name}
              maxLength={200}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label>
            Monthly limit
            <input
              className="input"
              type="number"
              step="0.01"
              min={0}
              value={limit || ''}
              onChange={(e) => setLimit(roundMoney(Math.max(0, Number(e.target.value))))}
            />
          </label>
        </div>
        {duplicate && (
          <p role="alert">
            A saved template already has this name. Pick a different name or select it above to
            edit.
          </p>
        )}
        <div className="budget-actions">
          <strong>
            {money(Math.abs(roundMoney(limit - total)))}{' '}
            {total > limit ? 'over the monthly limit' : 'unassigned'}
          </strong>
          <input
            className="input input--sm"
            type="search"
            aria-label="Find a template category"
            placeholder="Find a category…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <div className="budget-template-row">
          <span>Category</span>
          <span>Monthly ($)</span>
          <span>Share (%)</span>
        </div>
        {visible.map(({ category }) => {
          const id = String(category.id);
          const value = amounts[id] ?? 0;
          const set = (n: number) =>
            setAmounts((prev) => ({ ...prev, [id]: roundMoney(Math.max(0, n)) }));
          return (
            <div key={id} className="budget-template-row">
              <span>{category.name}</span>
              <input
                className="input input--sm"
                aria-label={category.name + ' monthly cost in dollars'}
                type="number"
                min={0}
                step="0.01"
                value={value || ''}
                onChange={(e) => set(Number(e.target.value))}
              />
              <input
                className="input input--sm"
                aria-label={category.name + ' budget percentage'}
                disabled={!limit}
                type="number"
                min={0}
                step="0.01"
                value={limit && value ? roundMoney((value / limit) * 100) : ''}
                onChange={(e) => set((limit * Number(e.target.value)) / 100)}
              />
            </div>
          );
        })}
      </div>
    </Modal>
  );
}
