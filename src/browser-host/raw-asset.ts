import * as NodeFS from "node:fs";

declare const __SPROUT_BROWSER_HOST_ASSETS__: Record<string, string> | undefined;

const assets =
  typeof __SPROUT_BROWSER_HOST_ASSETS__ === "undefined"
    ? undefined
    : __SPROUT_BROWSER_HOST_ASSETS__;

export type BrowserHostRawAsset =
  | "snapshot.raw.js"
  | "maskedText.raw.js"
  | "shrinkImage.raw.js"
  | "recordingEncoder.raw.js"
  | "titleChange.raw.js";

export function rawAsset(name: BrowserHostRawAsset): string {
  if (!assets) return NodeFS.readFileSync(new URL(`./raw/${name}`, import.meta.url), "utf8");
  const text = assets[name];
  if (text === undefined) throw new Error(`Missing bundled browser host asset: ${name}`);
  return text;
}
