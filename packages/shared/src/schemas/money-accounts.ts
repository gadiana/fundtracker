import { z } from 'zod';
import { MAX_CENTAVOS } from '../money';

const centavos = z.number().int('Use whole centavos').positive('Must be greater than zero').max(MAX_CENTAVOS);
const optionalNote = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((v) => (v ? v : undefined));

// ───────────── other income ─────────────

/** Money that doesn't come from student fees. */
export const INCOME_SOURCES = ['donation', 'sponsorship', 'fundraising', 'subsidy', 'other'] as const;
export type IncomeSource = (typeof INCOME_SOURCES)[number];
export const INCOME_SOURCE_LABELS: Record<IncomeSource, string> = {
  donation: 'Donation',
  sponsorship: 'Sponsorship',
  fundraising: 'Fundraising sales',
  subsidy: 'School subsidy',
  other: 'Other income',
};

export const otherIncomeCreateSchema = z.object({
  fundId: z.string().uuid('Choose the fund it goes to'),
  /** where the money was put; the default account (cash box) when left out */
  accountId: z.string().uuid().nullish(),
  source: z.enum(INCOME_SOURCES, { error: 'Choose where the money came from' }),
  payerName: z.string().trim().min(2, 'Who gave or paid the money?').max(150),
  description: z.string().trim().min(3, 'Describe what it is for').max(300),
  /** the receipt number the organization issued, or the donor's reference */
  reference: optionalNote(60),
  amount: centavos,
  /** when the money was received */
  receivedAt: z.coerce.date({ error: 'Choose the date received' }),
  /** photo of the receipt issued, deed of donation, sales summary... optional */
  attachmentId: z.string().uuid().nullish(),
  /** only the adviser and positions that see confidential funds see its details */
  isConfidential: z.boolean().default(false),
});
export type OtherIncomeCreateInput = z.input<typeof otherIncomeCreateSchema>;

export const otherIncomeVoidSchema = z.object({
  reason: z.string().trim().min(5, 'Give the reason for voiding (at least 5 characters)').max(500),
});

export const otherIncomePatchSchema = z.object({ isConfidential: z.boolean() }).strict();

// ───────────── money accounts ─────────────

export const MONEY_ACCOUNT_KINDS = ['cash', 'bank', 'ewallet'] as const;
export type MoneyAccountKind = (typeof MONEY_ACCOUNT_KINDS)[number];
export const MONEY_ACCOUNT_KIND_LABELS: Record<MoneyAccountKind, string> = { cash: 'Cash on hand', bank: 'Bank account', ewallet: 'E-wallet (GCash, Maya)' };

export const ACCOUNT_MOVEMENT_KIND_LABELS = {
  opening: 'Opening balance',
  collection: 'Student payment',
  income: 'Other income',
  release: 'Cash advance released',
  returned_change: 'Change returned',
  reimbursement: 'Reimbursement paid',
  transfer: 'Transfer',
  count_adjustment: 'Cash count difference',
  void: 'Voided',
} as const;
export type AccountMovementKind = keyof typeof ACCOUNT_MOVEMENT_KIND_LABELS;

export const moneyAccountSchema = z.object({
  name: z.string().trim().min(2, 'Name the account').max(60),
  kind: z.enum(MONEY_ACCOUNT_KINDS),
  /** bank and account number ending, GCash number... */
  details: optionalNote(120),
});
export const moneyAccountUpdateSchema = moneyAccountSchema.partial().extend({
  isActive: z.boolean().optional(),
  /** make this the account payments go to by default */
  isDefault: z.literal(true).optional(),
});

/** Moving money between accounts: depositing cash in the bank, withdrawing, cashing out GCash. */
export const transferSchema = z
  .object({
    fromAccountId: z.string().uuid('Choose where the money comes from'),
    toAccountId: z.string().uuid('Choose where the money goes'),
    amount: centavos,
    note: optionalNote(300),
  })
  .refine((t) => t.fromAccountId !== t.toAccountId, { message: 'Choose two different accounts', path: ['toAccountId'] });

/** The treasurer counts what is really in an account. */
export const cashCountSchema = z.object({
  /** centavos actually there; zero is allowed */
  counted: z.number().int('Use whole centavos').min(0).max(MAX_CENTAVOS),
  note: optionalNote(500),
  /** record the shortage or overage so the account matches the count */
  adjust: z.boolean().default(false),
});
