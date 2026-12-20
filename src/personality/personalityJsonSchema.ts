import { z } from 'zod'
import { personalityRecordSchema } from './personalityRecord'

/** JSON Schema (draft 2020-12) text for the record format, as committed under docs/schemas/. */
export function personalitySchemaJson(): string {
  const schema = {
    $id: 'https://github.com/ford442/the_jokesters/blob/main/docs/schemas/personality-record.v1.schema.json',
    title: 'Personality record v1',
    description: 'Shared personality / style / brain-tensor descriptor (the_jokesters, brain_viz, weeks_on_fire). See docs/PERSONALITY_RECORDS.md.',
    ...z.toJSONSchema(personalityRecordSchema),
  }
  return `${JSON.stringify(schema, null, 2)}\n`
}
