/**
 * Writes docs/schemas/personality-record.v1.schema.json from the zod schema in
 * src/personality/personalityRecord.ts — the file brain_viz / weeks_on_fire validate against.
 * Run: npx tsx scripts/generate-personality-schema.ts   (tests/unit/personalityRecord.test.ts fails when stale)
 */
import { writeFileSync } from 'node:fs'
import { personalitySchemaJson } from '../src/personality/personalityJsonSchema'

writeFileSync(new URL('../docs/schemas/personality-record.v1.schema.json', import.meta.url), personalitySchemaJson())
console.log('Wrote docs/schemas/personality-record.v1.schema.json')
