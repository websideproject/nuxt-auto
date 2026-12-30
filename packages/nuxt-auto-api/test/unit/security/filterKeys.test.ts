import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('#nuxt-auto-api-nitro', () => ({ useRuntimeConfig: () => ({}) }))
const { normalizeQuery } = await import('../../../src/runtime/server/handlers/createContextFromRegistry')

// The bracket filter turns URL text into nested objects, before anyone is authorized.
describe('bracket filter keys', () => {
  const before = Object.getOwnPropertyNames(Object.prototype).sort()
  afterEach(() => expect(Object.getOwnPropertyNames(Object.prototype).sort()).toEqual(before))

  it.each(['__proto__', 'constructor', 'prototype'])('refuses %s at any depth', (key) => {
    expect(() => normalizeQuery({ [`filter[${key}][x]`]: '1' })).toThrow(expect.objectContaining({ statusCode: 400 }))
    expect(() => normalizeQuery({ [`filter[status][${key}]`]: '1' })).toThrow(expect.objectContaining({ statusCode: 400 }))
  })

  it('builds the filter without a prototype, so a key only names itself', () => {
    const { filter } = normalizeQuery({ 'filter[status]': 'open', 'filter[views][$gt]': '10' })
    expect(Object.getPrototypeOf(filter)).toBeNull()
    expect({ ...filter, views: { ...filter.views } }).toEqual({ status: 'open', views: { $gt: '10' } })
  })

  it('answers 400 when a field is both a value and an operator', () => {
    expect(() => normalizeQuery({ 'filter[a]': '1', 'filter[a][$gt]': '2' })).toThrow(expect.objectContaining({ statusCode: 400 }))
  })
})
