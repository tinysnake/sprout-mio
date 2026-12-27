import { sql } from "drizzle-orm";
import { check, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { user } from "./auth-schema";

export const instanceSetup = sqliteTable(
  "instance_setup",
  {
    id: text("id").primaryKey(),
    adminUserId: text("admin_user_id").references(() => user.id, { onDelete: "restrict" }),
    completedAt: integer("completed_at", { mode: "timestamp_ms" }),
  },
  (table) => [
    check("instance_setup_singleton_check", sql`${table.id} = 'singleton'`),
    uniqueIndex("instance_setup_admin_user_unique").on(table.adminUserId),
    check(
      "instance_setup_selection_check",
      sql`(${table.adminUserId} is null) = (${table.completedAt} is null)`,
    ),
    check(
      "instance_setup_completed_at_check",
      sql`${table.completedAt} is null or typeof(${table.completedAt}) = 'integer'`,
    ),
  ],
);

export const accountRole = sqliteTable(
  "account_role",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => user.id, { onDelete: "cascade" }),
    role: text("role", { enum: ["admin", "member"] }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    check("account_role_role_check", sql`${table.role} in ('admin', 'member')`),
    check("account_role_created_at_check", sql`typeof(${table.createdAt}) = 'integer'`),
  ],
);

export const adminPasswordReset = sqliteTable(
  "admin_password_reset",
  {
    adminUserId: text("admin_user_id")
      .primaryKey()
      .references(() => user.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [
    check("admin_password_reset_token_hash_check", sql`length(${table.tokenHash}) = 64`),
    check(
      "admin_password_reset_time_check",
      sql`typeof(${table.expiresAt}) = 'integer' and ${table.expiresAt} > ${table.createdAt} and typeof(${table.createdAt}) = 'integer'`,
    ),
  ],
);
