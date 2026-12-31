import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readNavigationList, storeNavigationList } from './labeling-navigation'

/** sessionStorage with a size limit, like a browser's. */
function memoryStorage(limit: number) {
  const items = new Map<string, string>()
  return {
    get length() {
      return items.size
    },
    key: (i: number) => [...items.keys()][i] ?? null,
    getItem: (key: string) => items.get(key) ?? null,
    removeItem: (key: string) => void items.delete(key),
    setItem: (key: string, value: string) => {
      const others = [...items].reduce((sum, [k, v]) => sum + (k === key ? 0 : k.length + v.length), 0)
      if (others + key.length + value.length > limit) throw new Error('QuotaExceededError')
      items.set(key, value)
    }
  }
}

const ids = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${prefix}-${i}`)

describe('navigation list', () => {
  let storage: ReturnType<typeof memoryStorage>
  beforeEach(() => {
    vi.useFakeTimers()
    storage = memoryStorage(5000)
    vi.stubGlobal('window', {})
    vi.stubGlobal('sessionStorage', storage)
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('finds the record in the list and stores a list once, whichever record is opened', () => {
    const list = ids('a', 100)
    const key = storeNavigationList(list)
    for (let i = 0; i < list.length; i++) {
      expect(storeNavigationList(list)).toBe(key)
      expect(readNavigationList(key, list[i]!)).toEqual({ sentenceIds: list, currentIndex: i })
    }
    expect(storage.length).toBe(1)
  })

  it('makes room for the current list when the storage is full, keeping other entries', () => {
    storage.setItem('other', 'x')
    for (let page = 0; page < 20; page++) {
      const list = ids(`page${page}`, 100)
      expect(readNavigationList(storeNavigationList(list), list[3]!).currentIndex).toBe(3)
    }
    expect(storage.getItem('other')).toBe('x')
  })

  it('expires an hour after the last use and removes expired lists', () => {
    const old = storeNavigationList(['a', 'b'])
    vi.advanceTimersByTime(59 * 60_000)
    storeNavigationList(['a', 'b'])
    vi.advanceTimersByTime(59 * 60_000)
    expect(readNavigationList(old, 'b').currentIndex).toBe(1)
    vi.advanceTimersByTime(60_000)
    expect(readNavigationList(old, 'b').currentIndex).toBe(-1)
    storeNavigationList(['c'])
    expect(storage.getItem(old)).toBeNull()
  })

  it('gives no list for a record that is not in it, an unknown key or damaged data', () => {
    const key = storeNavigationList(['a', 'b'])
    storage.setItem('sentence-list-bad', '{')
    for (const [k, id] of [
      [key, 'z'],
      [null, 'a'],
      ['sentence-list-none', 'a'],
      ['sentence-list-bad', 'a']
    ] as const)
      expect(readNavigationList(k, id)).toEqual({ sentenceIds: [], currentIndex: -1 })
  })
})
