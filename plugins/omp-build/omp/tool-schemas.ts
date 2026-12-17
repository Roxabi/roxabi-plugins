import { z } from 'zod'
import { framingFormInputSchema, framingFormSchema } from '../engine/framing-form-schema.ts'

export const ompBuildPrepareCheckoutParametersSchema = z.strictObject({
  reference: z.string().trim().min(1),
})
export type OmpBuildPrepareCheckoutParameters = z.infer<typeof ompBuildPrepareCheckoutParametersSchema>

function jsonSchema(schema: z.ZodType): Record<string, unknown> {
  return Object.fromEntries(Object.entries(z.toJSONSchema(schema)))
}

const framingFormKinds = framingFormSchema.options.map((option) => option.shape.kind.value)

export const ompBuildPrepareCheckoutParametersJsonSchema = jsonSchema(ompBuildPrepareCheckoutParametersSchema)
/** Full JSON Schema projected into context only while framing is active. */
export const ompBuildFramingSubmitFullParametersJsonSchema = jsonSchema(framingFormInputSchema)
/** Compact static tool envelope; runtime parsing enforces full `framingFormInputSchema`. */
export const ompBuildFramingSubmitParametersJsonSchema: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['supplyToken', 'form'],
  properties: {
    supplyToken: { type: 'string', minLength: 1 },
    form: {
      type: 'object',
      additionalProperties: true,
      required: ['kind'],
      properties: {
        kind: { type: 'string', enum: framingFormKinds },
      },
    },
  },
}
