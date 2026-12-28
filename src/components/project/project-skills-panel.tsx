import { SettingsSection } from "./settings-section";

export function ProjectSkillsPanel({ projectId }: { projectId: string }) {
  return (
    <SettingsSection
      title="Pi 技能"
      description="正在实现当前 Project 的技能来源、安装与列表。"
      testId="project-skills-section"
      divided={false}
    >
      <p className="text-xs leading-6 text-muted-foreground">Project {projectId}</p>
    </SettingsSection>
  );
}
