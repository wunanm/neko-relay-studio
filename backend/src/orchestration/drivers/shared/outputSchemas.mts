export const patchSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['edits'],
  properties: {
    edits: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['before', 'after'],
        properties: { before: { type: 'string' }, after: { type: 'string' } },
      },
    },
  },
}

// Evidence is part of the review record, not a second model call.
const optionalFinding = { type: ['string', 'null'] }
export const reviewSchema = {
  type: 'object',
  properties: {
    quote: { type: 'string' },
    reading: { type: 'string' },
    conflictingReading: optionalFinding,
    issue: optionalFinding,
    previousResolved: { type: ['boolean', 'null'] },
  },
  required: ['quote', 'reading', 'conflictingReading', 'issue', 'previousResolved'],
  additionalProperties: false,
}
