/** Picks which of the viewer's real lines the double gets to see for the turn it is about to play. */
import { SemanticSearch } from '../utils/SemanticSearch'

/** Words every line shares; matching on them would rank lines by chattiness, not by topic. */
const STOPWORDS = new Set(
  ('a about all am an and any are as at be been but by can did do does for from get had has have he her him his how i if im in is it its ' +
    'just like me my no not now of on or our out real said say she so someone something that thats the their them then there they this ' +
    'to too up us was we were what when who why will with would yes you your youre').split(' '),
)

/**
 * Up to `max` lines for `topic`: the best lexical (TF-IDF) matches first, the newest lines filling
 * the remaining places. Returned oldest to newest. `topic` itself is never picked — echoing what
 * the viewer said a second ago is not an impression.
 */
export function pickRelevant(lines: readonly string[], topic: string, max: number): string[] {
  const query = topic.toLowerCase().replace(/[^a-z0-9\s]/g, '').split(/\s+/).filter((w) => !STOPWORDS.has(w)).join(' ')
  const picked = new Set<number>()
  const corpus = lines.map((summary, i) => ({ episodeId: String(i), summary }))
  for (const hit of SemanticSearch.searchMemories(query, corpus.filter((l) => l.summary !== topic.trim()), max)) picked.add(Number(hit.episodeId))
  for (let i = lines.length - 1; i >= 0 && picked.size < max; i--) if (lines[i] !== topic.trim()) picked.add(i)
  return [...picked].sort((a, b) => a - b).map((i) => lines[i])
}
