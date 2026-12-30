import type { PiCustomProviderApi } from "../../contracts/pi-provider";

export type PiCustomProviderApiOption = {
  value: PiCustomProviderApi;
  label: string;
  baseUrlPlaceholder: string;
  baseUrlHint: string;
};

export const PI_CUSTOM_PROVIDER_API_OPTIONS: readonly PiCustomProviderApiOption[] = [
  {
    value: "openai-completions",
    label: "OpenAI Chat Completions",
    baseUrlPlaceholder: "https://api.openai.com/v1",
    baseUrlHint: "OpenAI Chat Completions API 的根地址，通常包含 /v1。",
  },
  {
    value: "openai-responses",
    label: "OpenAI Responses",
    baseUrlPlaceholder: "https://api.openai.com/v1",
    baseUrlHint: "OpenAI Responses API 的根地址，通常包含 /v1。",
  },
  {
    value: "anthropic-messages",
    label: "Anthropic Messages",
    baseUrlPlaceholder: "https://api.anthropic.com",
    baseUrlHint: "Anthropic Messages API 的根地址，不含 /v1。",
  },
  {
    value: "google-generative-ai",
    label: "Google Gemini",
    baseUrlPlaceholder: "https://generativelanguage.googleapis.com/v1beta",
    baseUrlHint: "Gemini API 的版本根地址，例如 https://generativelanguage.googleapis.com/v1beta。",
  },
];

export function customProviderApiOption(api: PiCustomProviderApi): PiCustomProviderApiOption {
  return (
    PI_CUSTOM_PROVIDER_API_OPTIONS.find((option) => option.value === api) ??
    PI_CUSTOM_PROVIDER_API_OPTIONS[0]!
  );
}

export function customProviderApiLabel(api: PiCustomProviderApi): string {
  return customProviderApiOption(api).label;
}
