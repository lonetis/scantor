import { z } from 'zod'
import { DISCLAIMER_CONTENT_MAX_BYTES, DISCLAIMER_TITLE_MAX_LENGTH, utf8Length } from '../utils/disclaimer'
import { DISCLAIMER_FORMATS } from '../utils/enums'

// Request schemas of the `disclaimer` tag (docs/api.md): the disclaimer content an admin writes and previews.

const title = () => z.string().trim().max(DISCLAIMER_TITLE_MAX_LENGTH)
const content = () => z.string().refine((value) => utf8Length(value) <= DISCLAIMER_CONTENT_MAX_BYTES, 'must be at most 128 KiB')

/** A merge: omitted fields keep their value; `revision` is the revision the change is based on (optimistic concurrency). */
export const updateDisclaimerBody = z
  .strictObject({
    enabled: z.boolean().optional(),
    format: z.enum(DISCLAIMER_FORMATS).optional(),
    title: title().optional(),
    content: content().optional(),
    revision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  })
  .refine(
    (body) => body.enabled !== undefined || body.format !== undefined || body.title !== undefined || body.content !== undefined,
    'at least one of enabled, format, title or content is required',
  )
export type UpdateDisclaimerBody = z.infer<typeof updateDisclaimerBody>

export const previewDisclaimerBody = z.strictObject({ format: z.enum(DISCLAIMER_FORMATS), title: title(), content: content() })
export type PreviewDisclaimerBody = z.infer<typeof previewDisclaimerBody>
