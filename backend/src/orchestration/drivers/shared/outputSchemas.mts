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
const optionalFinding = {
  type: ['string', 'null'],
  description: 'Use null for no finding, never an empty string.',
}
export const reviewSchema = {
  type: 'object',
  properties: {
    quote: {
      type: 'string',
      description:
        'One exact contiguous nonempty substring of decoded submission only. Prefer a single source line.',
    },
    reading: { type: 'string', description: 'Nonempty assessment of the full submission.' },
    conflictingReading: optionalFinding,
    issue: optionalFinding,
    previousResolved: {
      type: ['boolean', 'null'],
      description: 'Null unless a previous issue was supplied.',
    },
  },
  required: ['quote', 'reading', 'conflictingReading', 'issue', 'previousResolved'],
  additionalProperties: false,
}
