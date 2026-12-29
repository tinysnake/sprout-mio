export const BROWSER_HOST_CLIENT_ID = "sprout-browser-host";
export const BROWSER_HOST_CONNECTION_ID = "stdio";

export const MAX_EVALUATION_BYTES = 64_000;
export const MAX_VISIBLE_TEXT_LENGTH = 20_000;
export const MAX_SCREENSHOT_WIDTH = 1280;
export const SCREENSHOT_TIMEOUT_MS = 3_000;
export const SNAPSHOT_TIMEOUT_MS = 10_000;
export const DEFAULT_ACTION_TIMEOUT_MS = 15_000;
export const MAX_OPERATION_TIMEOUT_MS = 60_000;

export const AGENT_TAB_LIMIT = 8;
export const SERVER_TAB_LIMIT = 32;
export const DOWNLOAD_LIMIT = 20;
export const DOWNLOAD_MAX_BYTES = 1024 * 1024 * 1024;
export const DIAGNOSTIC_BUFFER_LIMIT = 200;
export const ACTION_TIMELINE_LIMIT = 50;
export const RECORDING_FRAME_RATE = 30;
export const RECORDING_SCREENCAST = { format: "jpeg", quality: 90, everyNthFrame: 1 } as const;
export const RECORDING_CURSOR_GLIDE_MS = 300;
export const RECORDING_BINARY_EXPORT_MIN_BYTES = 8 * 1024 * 1024;
export const TREE_BOX = / \[box=(-?\d+),(-?\d+),(\d+),(\d+)\]/;
