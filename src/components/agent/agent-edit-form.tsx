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
  onSaved,
}: {
  profile: AgentProfile;
  initialCatalog: AppResult<AgentModelCatalogState>;
  onSaved: () => void;
}) {
  return (
    <AgentProfileEditor
      // 路由复用同一层组件时，profile 身份变化必须重建编辑状态。
      key={profile.id}
      profile={profile}
      initialCatalog={initialCatalog}
      loadModels={() => listAgentModelsFn()}
      testModel={(model) => testAgentModelFn({ data: { model } })}
      onSaved={onSaved}
      submit={(draft) =>
        updateAgentProfileFn({
          data: {
            agentProfileId: profile.id,
            name: draft.name,
            jobTitle: draft.jobTitle.trim() || null,
            description: draft.description.trim() || null,
            persona: draft.persona,
            model: draft.model.trim() || null,
            effort: draft.effort.trim() || null,
          },
        })
      }
    />
  );
}
