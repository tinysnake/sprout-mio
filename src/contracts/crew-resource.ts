import { z } from "zod";
import { environmentIdSchema } from "./environment";

export const crewResourceScopeSchema = z
  .object({
    environmentId: environmentIdSchema.optional(),
    operations: z.array(z.enum(["shell", "file_read", "file_write", "file_edit"])).min(1),
  })
  .strict();
export const crewResourceRequestSchema = crewResourceScopeSchema
  .extend({
    crewChatId: z.string().min(1),
    crewEpoch: z.number().int().nonnegative(),
    subjectKind: z.enum(["delegation", "lead_run"]),
    delegationId: z.string().min(1).optional(),
    attempt: z.number().int().positive().optional(),
    runId: z.string().min(1),
    clientRequestId: z.string().min(1).max(256),
  })
  .strict();
const nonEmptyString = z.string().min(1);
const optionalPositiveInt = z.number().int().positive().nullable();

/** 服务端 `crew_resource` 请求返回的原始 DB 行（Date 经 JSON 序列化成 ISO 字符串）。 */
export const crewResourceRequestViewSchema = z.strictObject({
  id: nonEmptyString,
  projectId: nonEmptyString,
  crewChatId: nonEmptyString,
  crewEpoch: z.number().int().nonnegative(),
  revision: z.number().int().nonnegative(),
  subjectKind: z.enum(["delegation", "lead_run"]),
  delegationId: nonEmptyString.nullable(),
  attempt: optionalPositiveInt,
  runId: nonEmptyString,
  instanceId: nonEmptyString,
  chatId: nonEmptyString,
  environmentId: nonEmptyString,
  incarnation: optionalPositiveInt,
  operationsJson: nonEmptyString,
  clientRequestId: z.string().min(1).max(256),
  payloadHash: nonEmptyString,
  approval: z.enum(["pending", "approved", "revoked"]),
  approvedByProfileId: nonEmptyString.nullable(),
  approvedByInstanceId: nonEmptyString.nullable(),
  state: z.enum(["queued", "allocated", "active", "releasing", "released", "held", "attention"]),
  mutationId: nonEmptyString.nullable(),
  grantId: nonEmptyString.nullable(),
  generation: z.number().int().nonnegative().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  releasedAt: z.iso.datetime().nullable(),
  reason: z.string().nullable(),
});
export type CrewResourceRequestView = z.infer<typeof crewResourceRequestViewSchema>;
export const crewResourceDecisionSchema = z
  .object({
    resourceRequestId: z.string().min(1),
    crewEpoch: z.number().int().nonnegative(),
    expectedRevision: z.number().int().nonnegative(),
  })
  .strict();
export const crewResourceReleaseSchema = z
  .object({ resourceRequestId: z.string().min(1) })
  .strict();
export const crewResourceTakeoverSchema = z
  .object({
    resourceRequestId: z.string().min(1),
    target: z
      .object({
        subjectKind: z.enum(["delegation", "lead_run"]),
        delegationId: z.string().min(1).optional(),
        attempt: z.number().int().positive().optional(),
        runId: z.string().min(1),
      })
      .strict(),
    clientRequestId: z.string().min(1).max(256),
  })
  .strict();
export const crewResourceListSchema = z.strictObject({});
export const crewResourceCallSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("request"), input: crewResourceRequestSchema }).strict(),
  z.object({ op: z.literal("list"), input: crewResourceListSchema }).strict(),
  z.object({ op: z.literal("approve"), input: crewResourceDecisionSchema }).strict(),
  z.object({ op: z.literal("revoke"), input: crewResourceDecisionSchema }).strict(),
  z.object({ op: z.literal("release"), input: crewResourceReleaseSchema }).strict(),
  z.object({ op: z.literal("takeover"), input: crewResourceTakeoverSchema }).strict(),
]);
export type CrewResourceRequestInput = z.infer<typeof crewResourceRequestSchema>;
export type CrewResourceListInput = z.infer<typeof crewResourceListSchema>;
export type CrewResourceDecisionInput = z.infer<typeof crewResourceDecisionSchema>;
export type CrewResourceTakeoverInput = z.infer<typeof crewResourceTakeoverSchema>;
