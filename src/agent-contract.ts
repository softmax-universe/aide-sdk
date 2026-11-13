/** AIDE 1.0.0 user messages. Regenerate from the published AIDE release; never redefine message bodies here. */
import Ajv from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'
import artifact from './generated/agent-contract.json' with { type: 'json' }
import type { components } from './generated/agent-contract'

const validator = new Ajv({ strict: false, allErrors: true })
addFormats(validator)

export type UserMessage = components['schemas']['ChatCompletionUserMessageParam']
export type ContentPart = Exclude<UserMessage['content'], string>[number]
const validateUserMessage = validator.compile({
  $ref: '#/components/schemas/ChatCompletionUserMessageParam',
  components: artifact.components,
})
export const isUserMessage = (value: unknown): value is UserMessage => Boolean(validateUserMessage(value))
export const contentParts = (message: UserMessage): ContentPart[] =>
  typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content
export const messageText = (message: UserMessage) =>
  contentParts(message)
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n')
