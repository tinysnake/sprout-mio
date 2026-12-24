import { describe, expect, it } from "vite-plus/test";
import { crewRailActiveTab } from "../src/components/chat/crew-rail-state";

const available = (topic: boolean, delegation: boolean, collab: boolean) => ({
  topic,
  delegation,
  collab,
});

describe("Crew rail 页签", () => {
  it("没有子会话时返回空", () => {
    expect(crewRailActiveTab(undefined, available(false, false, false))).toBeNull();
    expect(crewRailActiveTab("collab", available(false, false, false))).toBeNull();
  });

  it("没有显式页签时按委派、话题、协作顺序取可用项", () => {
    expect(crewRailActiveTab(undefined, available(true, true, true))).toBe("delegation");
    expect(crewRailActiveTab(undefined, available(true, false, true))).toBe("topic");
    expect(crewRailActiveTab(undefined, available(false, false, true))).toBe("collab");
  });

  it("显式页签可用时保留，不可用时回落到可用项", () => {
    expect(crewRailActiveTab("collab", available(true, true, true))).toBe("collab");
    expect(crewRailActiveTab("topic", available(false, false, true))).toBe("collab");
    expect(crewRailActiveTab("collab", available(true, false, false))).toBe("topic");
  });
});
