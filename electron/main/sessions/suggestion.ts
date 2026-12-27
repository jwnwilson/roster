/**
 * The hidden turn that proposes what the person might say next.
 *
 * It runs on the same agent, so it knows the conversation, but it is never
 * written to the transcript and it runs in planning mode, so it cannot act.
 */
export const SUGGESTION_PROMPT = [
  'Based on the conversation so far, write the single message the user is most likely to send next.',
  'Write it in the user’s voice, as one short line.',
  'Reply with only that message: no quotes, no preamble, no explanation, and do not use any tools.',
].join(' ')

/** Longer than this is a paragraph, not a message a person would send. */
const MAX_SUGGESTION_LENGTH = 280

/**
 * Reduces a raw reply to the message itself, or null when there is none worth
 * showing. Takes the first non-empty line, strips wrapping quotes, and refuses
 * anything that reads as an essay.
 */
export function cleanSuggestion(raw: string): string | null {
  const line = raw
    .split('\n')
    .map((part) => part.trim())
    .find((part) => part !== '')
  if (line === undefined) return null

  const unquoted = line.replace(/^(["'“”‘’`]+)|(["'“”‘’`]+)$/g, '').trim()
  if (unquoted === '' || unquoted.length > MAX_SUGGESTION_LENGTH) return null
  return unquoted
}
