import { z } from 'zod'
import type { FramingStage } from '../engine/framing-context-schema.ts'
import {
  type FramingForm,
  framingFormInputSchema,
  framingFormSchema,
  framingResultKind,
} from '../engine/framing-form-schema.ts'

export const ompBuildPrepareCheckoutParametersSchema = z.strictObject({
  reference: z.string().trim().min(1),
})
export type OmpBuildPrepareCheckoutParameters = z.infer<typeof ompBuildPrepareCheckoutParametersSchema>

function jsonSchema(schema: z.ZodType): Record<string, unknown> {
  return Object.fromEntries(Object.entries(z.toJSONSchema(schema)))
}

export const ompBuildPrepareCheckoutParametersJsonSchema = jsonSchema(ompBuildPrepareCheckoutParametersSchema)
export const ompBuildFramingSubmitParametersJsonSchema = jsonSchema(framingFormInputSchema)

const formLines = new Map<FramingForm['kind'], string>()

/** Only schema text is shared across projections, never the session, source index or token. */
function formLine(kind: FramingForm['kind']): string {
  const cached = formLines.get(kind)
  if (cached) return cached
  const schema = framingFormSchema.options.find((option) => option.shape.kind.value === kind)
  if (!schema) throw new Error(`Unknown framing form: ${kind}`)
  const line = `Form: ${JSON.stringify(z.toJSONSchema(schema, { reused: 'ref' }))}`
  formLines.set(kind, line)
  return line
}

export function framingFormGuide(stage: FramingStage, designed: boolean, wayfinderOffered: boolean): string {
  const lines = [
    'Send one matching object as a JSON string in formJson. Use the latest supplyToken.',
    formLine('question'),
    formLine('answer-only'),
    formLine('material'),
    formLine('select-existing'),
    formLine('wayfinder-offer'),
  ]
  if (!designed) lines.push(formLine(framingResultKind[stage]))
  if (designed || wayfinderOffered) {
    if (!designed) lines.push('Only Wayfinder may be proposed before stages finish.')
    lines.push('A Wayfinder proposal must cite the operator’s answer to a registered offer.', formLine('proposal'))
  }
  return lines.join('\n')
}
