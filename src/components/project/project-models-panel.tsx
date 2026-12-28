import { SettingsSection } from "./settings-section";

export function ProjectModelsPanel({ projectId }: { projectId: string }) {
  return (
    <SettingsSection
      title="Pi 模型"
      description="正在实现当前 Project 的 Provider 登录与自定义模型配置。"
      testId="project-models-section"
      divided={false}
    >
      <p className="text-xs leading-6 text-muted-foreground">Project {projectId}</p>
    </SettingsSection>
  );
}
