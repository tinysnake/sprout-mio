import type { AgentProfile } from "../../contracts/agent";
import type { AgentModelCatalogState } from "../../contracts/agent-model";
import type { AppResult } from "../../contracts/result";
import { listAgentModelsFn, testAgentModelFn } from "../../server/functions/agent-model";
import { updateAgentProfileFn } from "../../server/functions/agent";
import { AgentProfileEditor } from "./agent-profile-editor";

/** 编辑走 updateAgentProfile，不改 id 也不重建分身。 */
export function AgentEditForm({
  profile,
  initialCatalog,
  projectId,
  onSaved,
}: {
  profile: AgentProfile;
  initialCatalog: AppResult<AgentModelCatalogState>;
  /** Project 上下文只在从 Project 页面进入时存在；没有时手动输入模型仍可用。 */
  projectId?: string;
  onSaved: () => void;
}) {
  return (
    <AgentProfileEditor
      // 路由复用同一层组件时，profile 身份变化必须重建编辑状态。
      key={profile.id}
      profile={profile}
      initialCatalog={initialCatalog}
      hasProjectContext={projectId !== undefined}
      loadModels={() => listAgentModelsFn({ data: projectId ? { projectId } : {} })}
      testModel={(model) =>
        testAgentModelFn({ data: { model, ...(projectId ? { projectId } : {}) } })
      }
      onSaved={onSaved}
      submit={(draft) =>
        updateAgentProfileFn({
          data: {
            agentProfileId: profile.id,
            name: draft.name,
            jobTitle: draft.jobTitle.trim() || null,
            description: draft.description.trim() || null,
            persona: draft.persona,
            ...(profile.chatSideEnabled
              ? {
                  workingModel: draft.workingModel.trim() || null,
                  workingEffort: draft.workingEffort.trim() || null,
                  model: draft.chatModel.trim() || null,
                  effort: draft.chatEffort.trim() || null,
                }
              : {
                  model: draft.workingModel.trim() || null,
                  effort: draft.workingEffort.trim() || null,
                }),
          },
        })
      }
    />
  );
}
