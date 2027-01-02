export function isContextOverflowMessage(message) {
  if (typeof message !== "string") return false;
  return /context[_ -]?length[_ -]?exceeded|context (?:window|length)|maximum context length|prompt is too long|input (?:is )?too long|reduce the length of the messages|input token count exceeds/i.test(
    message,
  );
}
