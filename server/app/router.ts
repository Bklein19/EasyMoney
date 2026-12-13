import { getPlanner, savePlanner, savePlannerSchema, retirementHistory } from './retirement';
import { projectionSchema, projectRetirement } from './retirementProjection';
import { initTRPC } from '@trpc/server';
import { databaseBackupStatus } from '../database.ts';
import { createBackup, inspectBackup, listBackups, restoreBackup } from './backups.ts';
import { hasActiveSyncJobs } from './dataSync/jobs.ts';
import {
  openPasswordManagerSetup,
  passwordManagerStatus,
  turnOffPasswordManager,
} from './dataSync/browserSession.ts';
import { hasActiveCategorizationJobs } from './aiCategorization.ts';
import {
  automaticCategorizationStatus,
  retryAutomaticCategorization,
} from './automaticCategorization.ts';
import { z } from 'zod';
import {
  archiveAccount,
  closeAccount,
  listAccounts,
  unarchiveAccount,
  updateAccountMetadata,
} from './accounts.ts';
import { getAnalyticsReport, getSpendingExplorerTransactions } from './analytics.ts';
import {
  merchantReviewQueue,
  queueMerchantRecommendations,
  hasPendingMerchantRecommendations,
  merchantReviewScope,
  saveMerchantCategories,
  keepMerchantDifferences,
  reopenMerchantReview,
} from './merchantReview';
import { getBudgetingReport } from './budgetingReport.ts';
import {
  autoApplyAiCategorization,
  applyAiCategorizationSuggestions,
  createMerchantGroupingRule,
  getAutoApplyAiCategorizationJob,
  getAiCategorizationTransactionDetails,
  previewAiCategorization,
  startAutoApplyAiCategorizationJob,
} from './aiCategorization.ts';
import { listBudgets, setBudget, deleteBudget } from './budgets.ts';
import {
  budgetPlansSchema,
  getBudgetPlans,
  migrateBudgetPlans,
  saveBudgetPlans,
} from './budgetPlans.ts';
import {
  createCategorizationRule,
  deleteCategorizationRule,
  listCategorizationRules,
  updateCategorizationRule,
} from './categorizationRules.ts';
import { createCategory, deleteCategory, listCategories, updateCategory } from './categories.ts';
import { getDataFreshnessReport } from './dataFreshness.ts';
import { getDataCompleteness } from './dataCompleteness.ts';
import {
  cancelSyncJob,
  confirmSyncJob,
  discardSyncJob,
  getSyncJob,
  listSyncJobs,
  startSyncJob,
} from './dataSync/jobs.ts';
import { previewSyncReviewOutcomes } from './dataSync/reviewOutcomes.ts';
import { isSyncInstitutionId } from './dataSync/registry.ts';
import { listSyncTargets } from './dataSync/executionPlan.ts';
import type { SyncInstitutionId } from './dataSync/types.ts';
import {
  commitImport,
  listImportHistory,
  previewImport,
  reimportFile,
  reimportFiles,
  unimportFile,
  unimportFiles,
} from './imports.ts';
import { parserMaintenanceStatus, refreshChangedParsers } from './parserRefresh';
import { listImportProfiles, upsertImportProfile } from './importProfiles.ts';
import { getInvestmentNetWorthReport, getSavingsRateReport } from './investmentReports.ts';
import { saveLocalEnvValue } from './localEnv.ts';
import { getNetWorthReport } from './netWorth.ts';
import { getTransactionDetails } from './transactionDetails.ts';
import {
  categoryReviewQueue,
  categoryReviewDetail,
  decideCategoryReview,
  browseCategoryActivity,
  browseCategoryTransactions,
} from './categoryWorkspace';
import {
  categorizeTransactions,
  applyReviewedCategoryChanges,
  categorizeTransactionsByQuery,
  getTransactionCategorizationCoverage,
  getLatestTransactionCategoryUndoOperation,
  listTransactions,
  getTransactionContext,
  restoreTransactionCategories,
} from './transactions.ts';

const base = initTRPC.create();
let activeMutations = 0;
const t = {
  ...base,
  procedure: base.procedure.use(async ({ type, next }) => {
    if (type !== 'mutation') return next();
    if (databaseBackupStatus().restorePending)
      throw new Error('A backup restore is scheduled. Restart EasyMoney before making changes.');
    activeMutations++;
    try {
      return await next();
    } finally {
      activeMutations--;
    }
  }),
};

const optionalId = z.union([z.string(), z.number()]).nullish();
const analyticsInput = z.object({
  startDate: z.string().nullish(),
  endDate: z.string().nullish(),
  accountId: optionalId,
  accountIds: z.array(z.number().int().positive()).optional(),
  categoryFilterIds: z.array(z.union([z.string(), z.number()])).optional(),
  categoryFilterMode: z.enum(['include', 'exclude']).nullish(),
  groupMode: z.enum(['Auto', 'Daily', 'Weekly', 'Monthly', 'Quarterly', 'Yearly']).nullish(),
});
const categoryInput = z.object({
  name: z.string().min(1),
  parentId: optionalId,
  type: z.string().nullish(),
  categoryGroup: z.string().nullish(),
  description: z.string().nullish(),
  color: z.string().nullish(),
  icon: z.string().nullish(),
});
const categoryUpdateInput = categoryInput.partial().extend({
  id: z.union([z.string(), z.number()]),
});
const accountMetadataInput = z.object({
  id: z.union([z.string(), z.number()]),
  changes: z.object({
    name: z.unknown().optional(),
    institution: z.unknown().optional(),
    type: z.unknown().optional(),
    currency: z.unknown().optional(),
    accountHolder: z.unknown().optional(),
    last4: z.unknown().optional(),
    freshnessPolicy: z.enum(['regular', 'on-demand']).optional(),
  }),
});
const accountMappingIdInput = z.coerce.number().int().positive();
const accountMappingLast4Input = z
  .string()
  .trim()
  .regex(/^\d{4}$/)
  .nullable()
  .optional();
const accountMappingDecisionSchema = z.discriminatedUnion('mode', [
  z
    .object({
      sourceAccountId: accountMappingIdInput,
      last4: accountMappingLast4Input,
      mode: z.literal('existing'),
      accountId: accountMappingIdInput.nullable(),
    })
    .strict(),
  z
    .object({
      sourceAccountId: accountMappingIdInput,
      last4: accountMappingLast4Input,
      mode: z.literal('auto'),
      accountId: accountMappingIdInput.nullable().optional(),
    })
    .strict(),
  z
    .object({
      sourceAccountId: accountMappingIdInput,
      last4: accountMappingLast4Input,
      mode: z.literal('unarchive'),
      accountId: accountMappingIdInput,
    })
    .strict(),
  z
    .object({
      sourceAccountId: accountMappingIdInput,
      last4: accountMappingLast4Input,
      mode: z.literal('create'),
      account: z
        .object({
          name: z.string().nullable().optional(),
          institution: z.string().nullable().optional(),
          type: z.string().nullable().optional(),
          currency: z.string().nullable().optional(),
          accountHolder: z.string().nullable().optional(),
        })
        .strict(),
    })
    .strict(),
]);
const accountMappingDecisionInput = z.preprocess((value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value) || 'mode' in value) return value;
  return { ...value, mode: 'existing' };
}, accountMappingDecisionSchema);
const commitImportInput = z.object({
  accountId: optionalId,
  importFileId: optionalId,
  importRowIds: z.array(z.union([z.string(), z.number()])).nullish(),
  forceImportRowIds: z.array(z.union([z.string(), z.number()])).nullish(),
  balanceRowIds: z.array(z.union([z.string(), z.number()])).nullish(),
  transactions: z.array(z.unknown()).optional(),
  accountMappings: z.array(accountMappingDecisionInput).nullish(),
  importMeta: z.any().nullish(),
});
const syncGoalInput = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('current'), overlapDays: z.number().int().min(0).max(31).default(7) }),
  z.object({ kind: z.literal('backfill'), stopAt: z.string().optional() }),
  z.object({ kind: z.literal('range'), startDate: z.string(), endDate: z.string() }),
]);

function bytesFromBase64(value?: string | null) {
  if (!value) return new Uint8Array();
  return Uint8Array.from(Buffer.from(value, 'base64'));
}

export const appRouter = t.router({
  backups: t.router({
    list: t.procedure.query(() => listBackups()),
    create: t.procedure.mutation(() => createBackup()),
    inspect: t.procedure
      .input(z.object({ id: z.string() }))
      .query(({ input }) => inspectBackup(input.id)),
    restore: t.procedure.input(z.object({ id: z.string() })).mutation(({ input }) => {
      if (
        activeMutations > 1 ||
        hasActiveSyncJobs() ||
        hasActiveCategorizationJobs() ||
        hasPendingMerchantRecommendations() ||
        automaticCategorizationStatus().pending > 0
      ) {
        throw new Error('Wait for imports, sync, and categorization to finish before restoring.');
      }
      return restoreBackup(input.id);
    }),
  }),
  accounts: t.router({
    list: t.procedure
      .input(
        z
          .object({
            includeArchived: z.boolean().optional(),
          })
          .optional(),
      )
      .query(({ input }) => listAccounts(input ?? {})),

    updateMetadata: t.procedure
      .input(accountMetadataInput)
      .mutation(({ input }) => updateAccountMetadata(input.id, input.changes)),

    archive: t.procedure
      .input(z.object({ id: z.union([z.string(), z.number()]) }))
      .mutation(({ input }) => archiveAccount(input.id)),

    markClosed: t.procedure
      .input(
        z.object({
          id: z.union([z.string(), z.number()]),
          closedOn: z.string().optional(),
          destinationAccountId: z.number().int().positive().optional(),
        }),
      )
      .mutation(({ input }) => closeAccount(input.id, input.closedOn, input.destinationAccountId)),

    unarchive: t.procedure
      .input(z.object({ id: z.union([z.string(), z.number()]) }))
      .mutation(({ input }) => unarchiveAccount(input.id)),
  }),

  categories: t.router({
    recommendMerchants: t.procedure
      .input(
        z.object({ groupIds: z.array(z.string().min(1)).max(25), retry: z.boolean().optional() }),
      )
      .mutation(({ input }) => queueMerchantRecommendations(input)),
    merchantQueue: t.procedure
      .input(
        z
          .object({
            search: z.string().optional(),
            status: z.enum(['open', 'kept']).optional(),
            filter: z.enum(['uncategorized', 'conflict', 'movement']).optional(),
            offset: z.number().int().min(0).optional(),
          })
          .optional(),
      )
      .query(({ input }) => merchantReviewQueue(input)),
    merchantScope: t.procedure
      .input(
        z.object({
          groupId: z.string().min(1),
          scope: z.enum(['current', 'history', 'all']),
          categoryId: z.number().int().positive().optional(),
          offset: z.number().int().min(0).optional(),
        }),
      )
      .query(({ input }) => merchantReviewScope(input)),
    saveMerchant: t.procedure
      .input(
        z.object({
          groupId: z.string().min(1),
          scope: z.enum(['current', 'history', 'all']),
          categoryId: z.number().int().positive(),
          fingerprint: z.string().min(1),
        }),
      )
      // Category annotations are atomic and have durable Undo; do not snapshot import originals per click.
      .mutation(({ input }) => saveMerchantCategories(input)),
    keepMerchant: t.procedure
      .input(
        z.object({
          groupId: z.string().min(1),
          scope: z.enum(['current', 'history']),
          categoryId: z.number().int().positive().optional(),
          fingerprint: z.string().min(1),
        }),
      )
      .mutation(({ input }) => keepMerchantDifferences(input)),
    reopenMerchant: t.procedure
      .input(z.object({ groupId: z.string().min(1), fingerprint: z.string().min(1) }))
      .mutation(({ input }) => reopenMerchantReview(input)),
    reviewQueue: t.procedure
      .input(
        z
          .object({
            search: z.string().optional(),
            filter: z.enum(['all', 'conflicts', 'uncategorized', 'movement']).optional(),
            status: z.enum(['open', 'kept']).optional(),
            offset: z.number().int().min(0).optional(),
          })
          .optional(),
      )
      .query(({ input }) => categoryReviewQueue(input)),
    reviewDetail: t.procedure
      .input(z.object({ groupId: z.string().min(1), offset: z.number().int().min(0).optional() }))
      .query(({ input }) => categoryReviewDetail(input)),
    decideReview: t.procedure
      .input(
        z.object({
          groupId: z.string().min(1),
          fingerprint: z.string().min(1),
          decision: z.enum(['keep', 'reopen']),
        }),
      )
      .mutation(({ input }) => decideCategoryReview(input)),
    browse: t.procedure.query(() => browseCategoryActivity()),
    browseTransactions: t.procedure
      .input(
        z.object({
          categoryId: z.number().int().positive().nullable(),
          search: z.string().optional(),
          offset: z.number().int().min(0).optional(),
        }),
      )
      .query(({ input }) => browseCategoryTransactions(input)),
    list: t.procedure.query(() => listCategories()),

    create: t.procedure.input(categoryInput).mutation(({ input }) => createCategory(input)),

    update: t.procedure.input(categoryUpdateInput).mutation(({ input }) => {
      const { id, ...changes } = input;
      return updateCategory(id, changes);
    }),

    delete: t.procedure
      .input(z.object({ id: z.union([z.string(), z.number()]) }))
      .mutation(({ input }) => deleteCategory(input.id)),
  }),

  categorizationRules: t.router({
    list: t.procedure.query(() => listCategorizationRules()),

    create: t.procedure
      .input(
        z.object({
          categoryId: z.union([z.string(), z.number()]),
          pattern: z.string().min(1),
          matchType: z.string().nullish(),
          priority: z.union([z.string(), z.number()]).nullish(),
        }),
      )
      .mutation(({ input }) => createCategorizationRule(input)),

    update: t.procedure
      .input(
        z.object({
          id: z.union([z.string(), z.number()]),
          categoryId: z.union([z.string(), z.number()]).optional(),
          pattern: z.string().optional(),
          matchType: z.string().nullish(),
          priority: z.union([z.string(), z.number()]).nullish(),
        }),
      )
      .mutation(({ input }) => {
        const { id, ...changes } = input;
        return updateCategorizationRule(id, changes);
      }),

    delete: t.procedure
      .input(z.object({ id: z.union([z.string(), z.number()]) }))
      .mutation(({ input }) => deleteCategorizationRule(input.id)),
  }),

  budgets: t.router({
    plans: t.procedure.query(() => getBudgetPlans()),
    migratePlans: t.procedure
      .input(budgetPlansSchema)
      .mutation(({ input }) => migrateBudgetPlans(input)),
    savePlans: t.procedure
      .input(z.object({ plans: budgetPlansSchema, revision: z.number().int().nonnegative() }))
      .mutation(({ input }) => saveBudgetPlans(input)),
    list: t.procedure
      .input(z.object({ month: z.string().nullish() }).optional())
      .query(({ input }) => listBudgets(input ?? {})),

    report: t.procedure
      .input(
        z
          .object({
            startDate: z.iso.date().nullish(),
            endDate: z.iso.date().nullish(),
            month: z
              .string()
              .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
              .nullish(),
            globalBudget: z.number().nonnegative().nullish(),
            categoryPercents: z.record(z.string(), z.number().nonnegative()).nullish(),
            periodScale: z.number().positive().nullish(),
            planning: budgetPlansSchema.omit({ savedBudgets: true }).optional(),
            period: z.enum(['month', 'year', 'custom']).optional(),
          })
          .optional(),
      )
      .query(({ input }) => getBudgetingReport(input ?? {})),

    set: t.procedure
      .input(
        z.object({
          categoryId: z.union([z.string(), z.number()]),
          month: z.string().min(1),
          amount: z.number(),
        }),
      )
      .mutation(({ input }) => setBudget(input)),

    delete: t.procedure
      .input(z.object({ id: z.union([z.string(), z.number()]) }))
      .mutation(({ input }) => deleteBudget(input.id)),
  }),

  importProfiles: t.router({
    list: t.procedure.query(() => listImportProfiles()),

    upsert: t.procedure
      .input(
        z.object({
          headerSignature: z.string().min(1),
          profileName: z.string().nullish(),
          profileJson: z.string().min(1),
          mappingJson: z.string().nullish(),
          lastAccountId: optionalId,
        }),
      )
      .mutation(({ input }) => upsertImportProfile(input)),
  }),

  imports: t.router({
    parserRefreshStatus: t.procedure.query(() => parserMaintenanceStatus()),
    refreshParsers: t.procedure.mutation(() => refreshChangedParsers(true)),
    previewParserRefresh: t.procedure.mutation(() =>
      refreshChangedParsers(true, { validateOnly: true }),
    ),
    applyParserRefresh: t.procedure
      .input(z.object({ inputRevision: z.string().min(1) }))
      .mutation(({ input }) =>
        refreshChangedParsers(true, { expectedRevision: input.inputRevision }),
      ),
    preview: t.procedure
      .input(
        z.object({
          fileName: z.string().min(1),
          text: z.string(),
          fileBase64: z.string().nullish(),
          customProfile: z.any().nullish(),
        }),
      )
      .mutation(({ input }) =>
        previewImport({
          fileName: input.fileName,
          text: input.text,
          fileBytes: bytesFromBase64(input.fileBase64),
          customProfile: input.customProfile,
        }),
      ),

    commit: t.procedure
      .input(commitImportInput)
      .mutation(({ input }) => commitImport(input as Parameters<typeof commitImport>[0])),

    history: t.procedure.query(() => ({ imports: listImportHistory() })),

    unimport: t.procedure
      .input(z.object({ importFileId: z.union([z.string(), z.number()]) }))
      .mutation(({ input }) => unimportFile(input.importFileId)),

    reimport: t.procedure
      .input(z.object({ importFileId: z.union([z.string(), z.number()]) }))
      .mutation(({ input }) => reimportFile(input.importFileId)),

    bulkUnimport: t.procedure
      .input(z.object({ importFileIds: z.array(z.union([z.string(), z.number()])) }))
      .mutation(({ input }) => unimportFiles(input.importFileIds)),

    bulkReimport: t.procedure
      .input(z.object({ importFileIds: z.array(z.union([z.string(), z.number()])) }))
      .mutation(({ input }) => reimportFiles(input.importFileIds)),
  }),

  dataFreshness: t.router({
    completeness: t.procedure
      .input(
        z
          .object({
            accountIds: z.array(z.number().int().positive()).optional(),
            startDate: z.iso.date().nullish(),
            endDate: z.iso.date().nullish(),
          })
          .optional(),
      )
      .query(({ input }) => getDataCompleteness(input)),
    report: t.procedure
      .input(z.object({ today: z.string().optional() }).optional())
      .query(({ input }) => getDataFreshnessReport(input ?? {})),

    catchUp: t.procedure
      .input(z.object({ today: z.string().optional() }).optional())
      .query(({ input }) => getDataFreshnessReport(input ?? {}).catchUp),
  }),

  dataSync: t.router({
    jobs: t.procedure.query(() => listSyncJobs()),
    targets: t.procedure.query(() => listSyncTargets()),
    sharedBankLogin: t.procedure.query(() => passwordManagerStatus()),
    turnOffPasswordManager: t.procedure.mutation(() => turnOffPasswordManager()),
    openPasswordManagerSetup: t.procedure.mutation(() => openPasswordManagerSetup()),

    start: t.procedure
      .input(
        z.object({
          institutionId: z.custom<SyncInstitutionId>(
            isSyncInstitutionId,
            'Unsupported institution connector',
          ),
          connectionId: z.string().optional(),
          goal: syncGoalInput,
        }),
      )
      .mutation(({ input }) => startSyncJob(input)),

    status: t.procedure
      .input(z.object({ runId: z.string().min(1) }))
      .query(({ input }) => getSyncJob(input.runId)),

    cancel: t.procedure
      .input(z.object({ runId: z.string().min(1) }))
      .mutation(({ input }) => cancelSyncJob(input.runId)),

    confirm: t.procedure
      .input(
        z.object({
          runId: z.string().min(1),
          accountMappings: z.array(accountMappingDecisionSchema).nullish(),
          outcomeRevision: z.string().min(1),
        }),
      )
      .mutation(({ input }) =>
        confirmSyncJob(input.runId, input.accountMappings, input.outcomeRevision),
      ),

    outcomes: t.procedure
      .input(
        z.object({
          runId: z.string().min(1),
          accountMappings: z.array(accountMappingDecisionSchema).nullish(),
        }),
      )
      .query(async ({ input }) => {
        const job = await getSyncJob(input.runId);
        if (job?.status !== 'awaiting-confirmation' || !job.review)
          throw new Error('No pending import review.');
        return previewSyncReviewOutcomes(job.review, input.accountMappings);
      }),

    discard: t.procedure
      .input(z.object({ runId: z.string().min(1) }))
      .mutation(({ input }) => discardSyncJob(input.runId)),
  }),

  transactions: t.router({
    applyReviewedCategories: t.procedure
      .input(
        z.object({
          label: z.string().min(1).max(200),
          changes: z
            .array(
              z.object({
                transactionId: z.string().min(1),
                categoryId: z.number().int().positive().nullable(),
                expected: z.object({
                  categoryId: z.number().int().nullable(),
                  accountId: z.number().int(),
                  date: z.string(),
                  amountCents: z.number().int(),
                  description: z.string().nullable(),
                }),
              }),
            )
            .min(1)
            .max(5000),
        }),
      )
      .mutation(({ input }) => applyReviewedCategoryChanges(input)),
    details: t.procedure
      .input(z.object({ ledgerTransactionId: z.string().min(1) }))
      .query(({ input }) => getTransactionDetails(input.ledgerTransactionId)),
    context: t.procedure
      .input(
        z.object({
          ledgerTransactionId: z.string().min(1),
          beforeLimit: z.number().int().min(1).max(50).optional(),
          afterLimit: z.number().int().min(1).max(50).optional(),
        }),
      )
      .query(({ input }) => getTransactionContext(input)),
    list: t.procedure
      .input(
        z
          .object({
            accountId: optionalId,
            accountIds: z.array(z.number().int().positive()).optional(),
            categoryId: optionalId,
            accountKind: z.string().nullish(),
            startDate: z.string().nullish(),
            endDate: z.string().nullish(),
            search: z.string().nullish(),
            type: z.string().nullish(),
            flowType: z.string().nullish(),
            sortBy: z.string().nullish(),
            limit: optionalId,
            offset: optionalId,
            includeArchived: z.boolean().nullish(),
          })
          .optional(),
      )
      .query(({ input }) => listTransactions(input ?? {})),

    categorize: t.procedure
      .input(
        z.object({
          transactionIds: z.array(z.union([z.string(), z.number()])).min(1),
          categoryId: optionalId,
        }),
      )
      .mutation(({ input }) => categorizeTransactions(input)),

    categorizeMatching: t.procedure
      .input(
        z.object({
          query: z
            .object({
              accountId: optionalId,
              accountIds: z.array(z.number().int().positive()).optional(),
              categoryId: optionalId,
              accountKind: z.string().nullish(),
              startDate: z.string().nullish(),
              endDate: z.string().nullish(),
              search: z.string().nullish(),
              type: z.string().nullish(),
              flowType: z.string().nullish(),
              sortBy: z.string().nullish(),
              includeArchived: z.boolean().nullish(),
            })
            .optional(),
          categoryId: optionalId,
        }),
      )
      .mutation(({ input }) => categorizeTransactionsByQuery(input)),

    restoreCategories: t.procedure
      .input(
        z.object({
          undoOperationId: z.union([z.string(), z.number()]),
        }),
      )
      .mutation(({ input }) => restoreTransactionCategories(input)),

    latestCategoryUndo: t.procedure.query(() => getLatestTransactionCategoryUndoOperation()),

    categorizationCoverage: t.procedure.query(() => getTransactionCategorizationCoverage()),

    automaticCategorizationStatus: t.procedure.query(() => automaticCategorizationStatus()),
    retryAutomaticCategorization: t.procedure.mutation(() => retryAutomaticCategorization()),

    aiCategorizationPreview: t.procedure
      .input(
        z
          .object({
            limit: z.number().optional(),
            sort: z.enum(['count', 'money']).optional(),
          })
          .optional(),
      )
      .mutation(({ input }) => previewAiCategorization(input ?? {})),

    createMerchantGroupingRule: t.procedure
      .input(
        z.object({
          sourceMerchantKey: z.string().min(1),
          strategy: z.enum(['bank_description_counterparty', 'individual_transactions']).optional(),
        }),
      )
      .mutation(({ input }) => createMerchantGroupingRule(input)),

    applyAiCategorization: t.procedure
      .input(
        z.object({
          suggestions: z.array(
            z.object({
              transactionId: z.string().min(1),
              categoryId: z.union([z.string(), z.number()]),
            }),
          ),
        }),
      )
      .mutation(({ input }) => applyAiCategorizationSuggestions(input)),

    autoApplyAiCategorization: t.procedure
      .input(
        z
          .object({
            sort: z.enum(['count', 'money']).optional(),
          })
          .optional(),
      )
      .mutation(({ input }) => autoApplyAiCategorization(input ?? {})),

    startAutoApplyAiCategorization: t.procedure
      .input(
        z
          .object({
            sort: z.enum(['count', 'money']).optional(),
          })
          .optional(),
      )
      .mutation(({ input }) => startAutoApplyAiCategorizationJob(input ?? {})),

    autoApplyAiCategorizationJob: t.procedure
      .input(
        z.object({
          jobId: z.string().min(1),
        }),
      )
      .query(({ input }) => getAutoApplyAiCategorizationJob(input)),

    aiCategorizationTransactionDetails: t.procedure
      .input(
        z.object({
          transactionIds: z.array(z.string()).min(1),
        }),
      )
      .query(({ input }) => getAiCategorizationTransactionDetails(input)),

    saveOpenAiCategorizationSettings: t.procedure
      .input(
        z.object({
          apiKey: z.string().min(1),
          model: z.string().optional(),
        }),
      )
      .mutation(({ input }) => {
        saveLocalEnvValue('OPENAI_API_KEY', input.apiKey.trim());
        if (input.model?.trim()) {
          saveLocalEnvValue('OPENAI_CATEGORIZATION_MODEL', input.model.trim());
        }
        return { ok: true };
      }),
  }),

  netWorth: t.router({
    report: t.procedure.query(() => getNetWorthReport()),
  }),

  reports: t.router({
    retirementHistory: t.procedure.query(() => retirementHistory()),
    retirementPlan: t.procedure.query(() => getPlanner()),
    saveRetirementPlan: t.procedure
      .input(savePlannerSchema)
      .mutation(({ input }) => savePlanner(input)),
    projection: t.procedure
      .input(projectionSchema)
      .query(({ input }) => ({ ...projectRetirement(input), assumptions: input })),
    netWorth: t.procedure.query(() => getInvestmentNetWorthReport()),
    savingsRate: t.procedure.query(() => getSavingsRateReport()),
  }),

  analytics: t.router({
    spendingExplorer: t.procedure
      .input(analyticsInput.optional())
      .query(async ({ input }) => (await getAnalyticsReport(input ?? {}, false)).spendingExplorer),
    spendingTransactions: t.procedure
      .input(
        z.object({
          scope: analyticsInput.optional(),
          nodeId: z.string().min(1).max(10000),
          search: z.string().max(1000).optional(),
          sortBy: z.enum(['date_desc', 'date_asc', 'absolute_desc', 'absolute_asc']).optional(),
          offset: z.number().int().nonnegative().optional(),
        }),
      )
      .query(({ input }) => getSpendingExplorerTransactions(input)),
    report: t.procedure
      .input(analyticsInput.extend({ includeTransactions: z.boolean().optional() }).optional())
      .query(({ input }) => {
        const { includeTransactions, ...scope } = input ?? {};
        return getAnalyticsReport(scope, includeTransactions);
      }),
  }),
});

export type AppRouter = typeof appRouter;
