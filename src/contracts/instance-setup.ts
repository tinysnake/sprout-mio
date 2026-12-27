import { z } from "zod";
import type { AppResult } from "./result";
import type { FieldErrors } from "./field-errors";
export { fieldErrorsFrom } from "./field-errors";

const passwordSchema = z.string().min(8, "密码至少 8 位").max(128, "密码最多 128 位");

export const initializeAdministratorInput = z
  .object({
    name: z.string().trim().min(1, "请输入姓名").max(80, "姓名最多 80 个字符"),
    email: z.email("请输入有效的邮箱地址").max(254, "邮箱过长"),
    password: passwordSchema,
    confirmPassword: z.string(),
  })
  .refine((input) => input.password === input.confirmPassword, {
    path: ["confirmPassword"],
    message: "两次输入的密码不一致",
  });
export type InitializeAdministratorInput = z.infer<typeof initializeAdministratorInput>;

export const redeemAdminPasswordResetInput = z
  .object({
    token: z.string().min(1).max(512),
    password: passwordSchema,
    confirmPassword: z.string(),
  })
  .refine((input) => input.password === input.confirmPassword, {
    path: ["confirmPassword"],
    message: "两次输入的密码不一致",
  });
export type RedeemAdminPasswordResetInput = z.infer<typeof redeemAdminPasswordResetInput>;

export type InstanceSetupResult<T> = AppResult<T> & { fieldErrors?: FieldErrors };
