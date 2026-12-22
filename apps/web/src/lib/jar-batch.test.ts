import { describe, expect, it } from 'vitest'
import type { ServerJarUploadPreview } from '@mmsmanager/shared'
import { MAX_SERVER_JAR_BATCH_FILES, MAX_SERVER_JAR_BYTES } from '@mmsmanager/shared'
import { canInstallReviewedJars, competingJarIds, existingJarConflict, prepareJarSelection } from './jar-batch'

const file = (name: string, size = 100) => ({ name, size })
const preview: ServerJarUploadPreview = { token: 'a'.repeat(64), modId: null, conflict: null, modIdConflicts: [] }

describe('JAR queue', () => {
  it('limits each file and the batch count before making a request', () => {
    expect(prepareJarSelection(Array.from({ length: MAX_SERVER_JAR_BATCH_FILES + 1 }, (_, i) => file(`${i}.jar`)))).toMatchObject({ items: [], error: expect.any(String) })
    expect(prepareJarSelection([file('valid.JAR', MAX_SERVER_JAR_BYTES), file('big.jar', MAX_SERVER_JAR_BYTES + 1), file('bad@.jar'), file('empty.jar', 0)])
      .items.map((item) => item.status)).toEqual(['waiting', 'error', 'error', 'error'])
    expect(prepareJarSelection([file('first.jar'), file('FIRST.JAR')]).items.map((item) => item.status)).toEqual(['error', 'error'])
  })

  it('does not auto-select replacement; Skip leaves other files ready and Cancel does not install', () => {
    const { items } = prepareJarSelection([file('existing.JAR'), file('other.jar')])
    const [existing, other] = items
    if (!existing || !other) throw new Error('test items missing')
    expect(canInstallReviewedJars(items)).toBe(false)
    expect(existing.decision).toBeNull()
    existing.preview = { ...preview, conflict: { fileName: 'Existing.jar', state: 'disabled' } }
    other.preview = preview
    expect(existingJarConflict(existing, [])?.state).toBe('disabled')
    expect(canInstallReviewedJars(items)).toBe(false)
    existing.decision = 'replace'
    expect(canInstallReviewedJars(items)).toBe(true)
    existing.decision = null
    existing.status = 'skipped'
    expect(canInstallReviewedJars(items)).toBe(true)
    other.status = 'skipped'
    expect(canInstallReviewedJars(items)).toBe(false)
  })

  it('blocks duplicate IDs across selected JARs and installed filenames until a candidate is skipped', () => {
    const { items } = prepareJarSelection([file('one.jar'), file('two.jar')])
    const [one, two] = items
    if (!one || !two) throw new Error('test items missing')
    one.preview = { ...preview, modId: 'example' }
    two.preview = { ...preview, modId: 'Example' }
    expect(competingJarIds(one, items)).toEqual(['two.jar'])
    expect(canInstallReviewedJars(items)).toBe(false)
    two.status = 'skipped'
    expect(canInstallReviewedJars(items)).toBe(true)
    one.preview.modIdConflicts = [{ fileName: 'third.jar', state: 'enabled' }]
    expect(canInstallReviewedJars(items)).toBe(false)
  })
})
