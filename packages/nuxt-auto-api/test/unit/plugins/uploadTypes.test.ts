import { describe, expect, it, vi } from 'vitest'

vi.stubGlobal('defineEventHandler', (h: any) => h)
const { storedExtension, storedType } = await import('../../../src/runtime/server/handlers/plugins/upload')

describe('what an upload is stored as', () => {
  it('keeps an ordinary file, and stores one a browser would run as .bin', () => {
    expect(storedExtension('a.PNG', ['image/*'])).toBe('png')
    for (const name of ['a.html', 'a.svg', 'a.png.HTM', 'a.js', 'noext']) expect(storedExtension(name, ['image/*'])).toBe('bin')
    expect(storedExtension('a.svg', ['image/svg+xml'])).toBe('svg')
  })
  it('never serves a type a browser would run, unless accept lists it', () => {
    expect(storedType('image/png', 'png', ['image/*'])).toBe('image/png')
    expect(storedType('Text/HTML; charset=utf-8', 'png')).toBe('application/octet-stream')
    expect(storedType('image/svg+xml', 'png', ['image/*'])).toBe('application/octet-stream')
    expect(storedType('image/svg+xml', 'svg', ['image/svg+xml'])).toBe('image/svg+xml')
    expect(storedType(undefined, 'png')).toBe('application/octet-stream')
  })
})
