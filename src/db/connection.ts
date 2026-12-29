import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import * as schema from "./schema";

export type TransactionRollbackCleanup = (afterRollback: boolean) => void;

const transactionFrames: TransactionRollbackCleanup[][] = [];

/** Registers an external-side-effect cleanup for the innermost SQLite transaction frame. */
export function registerTransactionRollbackCleanup(cleanup: TransactionRollbackCleanup): void {
  transactionFrames[transactionFrames.length - 1]?.push(cleanup);
}

function runCleanups(callbacks: TransactionRollbackCleanup[], afterRollback: boolean): void {
  for (const callback of callbacks) {
    try {
      callback(afterRollback);
    } catch {
      // Cleanup failure never masks the original transaction error.
    }
  }
}

/**
 * Wraps better-sqlite3 transaction functions so external artifacts provisioned inside
 * any transaction can register compensation that runs only if that transaction rolls
 * back. Nested successful frames merge into their parent; a failed outer frame runs
 * its compensation after reacquiring the write lock so another process cannot claim
 * the artifact between the ownership check and cleanup.
 */
type TransactionMode = (...args: unknown[]) => unknown;
type TransactionFunction = TransactionMode & {
  immediate: TransactionMode;
  deferred: TransactionMode;
  exclusive: TransactionMode;
};

function instrumentTransactions(sqlite: Database.Database): void {
  const originalTransaction = sqlite.transaction.bind(sqlite) as unknown as (
    fn: (...args: unknown[]) => unknown,
  ) => TransactionFunction;
  const runFrame = (run: () => unknown) => {
    const frame: TransactionRollbackCleanup[] = [];
    transactionFrames.push(frame);
    try {
      const result = run();
      transactionFrames.pop();
      const parent = transactionFrames[transactionFrames.length - 1];
      if (parent) parent.push(...frame);
      return result;
    } catch (error) {
      transactionFrames.pop();
      const parent = transactionFrames[transactionFrames.length - 1];
      if (parent) {
        runCleanups(frame, false);
      } else {
        try {
          originalTransaction(() => runCleanups(frame, true)).immediate();
        } catch {
          // SQLite unavailable: preserve the original error.
        }
      }
      throw error;
    }
  };
  const wrap = (transaction: TransactionFunction): TransactionFunction => {
    const wrapped = ((...args: unknown[]) =>
      runFrame(() => transaction(...args))) as TransactionFunction;
    wrapped.immediate = (...args: unknown[]) => runFrame(() => transaction.immediate(...args));
    wrapped.deferred = (...args: unknown[]) => runFrame(() => transaction.deferred(...args));
    wrapped.exclusive = (...args: unknown[]) => runFrame(() => transaction.exclusive(...args));
    return wrapped;
  };
  sqlite.transaction = ((fn: (...args: unknown[]) => unknown) =>
    wrap(originalTransaction(fn))) as unknown as typeof sqlite.transaction;
}

export function openDatabase(databaseUrl: string) {
  if (databaseUrl !== ":memory:") mkdirSync(dirname(databaseUrl), { recursive: true });
  const sqlite = new Database(databaseUrl);
  try {
    sqlite.pragma("foreign_keys = ON");
    sqlite.pragma("journal_mode = WAL");
    instrumentTransactions(sqlite);
    return { sqlite, db: drizzle(sqlite, { schema }) };
  } catch (error) {
    sqlite.close();
    throw error;
  }
}

export type DatabaseConnection = ReturnType<typeof openDatabase>;
