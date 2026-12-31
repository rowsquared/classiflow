// Previous/next on the labelling screen walks the queue page the record was
// opened from. The list of ids is kept in sessionStorage (URLs would get too
// long) under a key passed as `?list=`; it expires after an hour without use.
// A list is stored once, however many of its records are opened: with a key per
// record the storage filled up after some hundred records of a large page.

const PREFIX = 'sentence-list-'
const MAX_AGE_MS = 60 * 60 * 1000

export type NavigationList = { sentenceIds: string[]; currentIndex: number }

const NO_LIST: NavigationList = { sentenceIds: [], currentIndex: -1 }

/** Short, stable key for a list (FNV-1a; the ids are checked again when reading). */
function keyFor(serializedIds: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < serializedIds.length; i++) {
    hash = Math.imul(hash ^ serializedIds.charCodeAt(i), 0x01000193)
  }
  return `${PREFIX}${(hash >>> 0).toString(36)}`
}

/** Removes stored lists: the expired ones, or every one but `keep`. */
function prune(keep: string, all: boolean) {
  const keys = Array.from({ length: sessionStorage.length }, (_, i) => sessionStorage.key(i))
  for (const key of keys) {
    if (!key?.startsWith(PREFIX) || key === keep) continue
    if (all || !readFresh(key)) sessionStorage.removeItem(key)
  }
}

function readFresh(storageKey: string): string[] | null {
  try {
    const data = JSON.parse(sessionStorage.getItem(storageKey) ?? 'null') as {
      sentenceIds?: unknown
      timestamp?: unknown
    } | null
    if (typeof data?.timestamp !== 'number' || Date.now() - data.timestamp >= MAX_AGE_MS) return null
    return Array.isArray(data.sentenceIds)
      ? data.sentenceIds.filter((id): id is string => typeof id === 'string')
      : null
  } catch {
    return null
  }
}

/** Stores the list (or renews it) and returns the `?list=` value for opening one of its records. */
export function storeNavigationList(sentenceIds: string[]): string {
  const storageKey = keyFor(JSON.stringify(sentenceIds))
  const value = JSON.stringify({ sentenceIds, timestamp: Date.now() })
  try {
    prune(storageKey, false)
    try {
      sessionStorage.setItem(storageKey, value)
    } catch {
      // Full: older lists make room for the one in use.
      prune(storageKey, true)
      sessionStorage.setItem(storageKey, value)
    }
  } catch {
    // Storage disabled or still full: the record opens without previous/next.
  }
  return storageKey
}

/** The list for this record, or an empty one (no `?list=`, expired, or the record is not in it). */
export function readNavigationList(storageKey: string | null, sentenceId: string): NavigationList {
  if (!storageKey?.startsWith(PREFIX) || typeof window === 'undefined') return NO_LIST
  const sentenceIds = readFresh(storageKey)
  const currentIndex = sentenceIds?.indexOf(sentenceId) ?? -1
  return sentenceIds && currentIndex >= 0 ? { sentenceIds, currentIndex } : NO_LIST
}
