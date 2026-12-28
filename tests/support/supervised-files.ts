/** Shared assertions for the private supervised local Files port. Every
 * operation travels the same installed admission path; a denial returns no
 * value. */
import type { Budget, OriginRef } from '@dsh-plugin-multi-root-workspace/application/ports'
import type { supervisedFiles } from '@dsh-plugin-multi-root-workspace/distribution/bootstrap'

export type SupervisedFilesPort = Omit<NonNullable<ReturnType<typeof supervisedFiles>>, 'skills'>
export type SupervisedRoot = 'primary' | Readonly<{ kind: 'additional'; rootId: string }>

/** Exercise list/stat/read/readBytes against one admitted root holding a
 * known text file. The exact content proves the real Files engine answered. */
export async function exerciseSupervisedFiles(
  files: SupervisedFilesPort,
  origin: OriginRef,
  root: SupervisedRoot,
  fixture: Readonly<{ file: string; text: string; dir?: readonly string[] }>,
  budget: () => Budget,
): Promise<void> {
  const { file, text, dir } = fixture
  const size = Buffer.byteLength(text, 'utf8')
  const listing = await files.list(origin, root, [], budget())
  if (!listing.ok || !listing.value.entries.some(entry => entry.name === file && entry.type === 'file')) {
    throw new Error('supervised list missed the fixture file')
  }
  const fileStat = await files.stat(origin, root, [file], budget())
  if (!fileStat.ok || fileStat.value.kind !== 'file' || fileStat.value.size !== size) {
    throw new Error('supervised stat returned the wrong file attributes')
  }
  const rootStat = await files.stat(origin, root, [], budget())
  if (rootStat.ok || rootStat.error.code !== 'invalid-ref') {
    throw new Error('a root stat without components was not refused')
  }
  if (dir !== undefined) {
    const dirStat = await files.stat(origin, root, dir, budget())
    if (!dirStat.ok || dirStat.value.kind !== 'directory') {
      throw new Error('supervised stat returned the wrong directory attributes')
    }
  }
  const slice = await files.readBytes(origin, root, [file], budget(), 1, 3)
  if (!slice.ok || Buffer.from(slice.value.bytes).toString('utf8') !== text.slice(1, 4)) {
    throw new Error('supervised readBytes returned the wrong slice')
  }
  const eof = await files.readBytes(origin, root, [file], budget(), size + 64, 4)
  if (!eof.ok || eof.value.bytes.length !== 0) throw new Error('supervised readBytes past EOF was not empty')
  const negative = await files.readBytes(origin, root, [file], budget(), -1, 4)
  if (negative.ok || 'value' in negative) throw new Error('a negative byte range was accepted')
  const escape = await files.stat(origin, root, ['..'], budget())
  if (escape.ok || 'value' in escape) throw new Error('a parent escape component was accepted')
  const copied = await files.readBytes({ ...origin } as OriginRef, root, [file], budget(), 0, 1)
  if (copied.ok || 'value' in copied) throw new Error('a copied origin reached readBytes')
  const found = await files.search(origin, root, [], budget(), ` ${file} `)
  if (!found.ok || found.value.matches.length !== 1 ||
    found.value.matches[0]!.path !== file || found.value.matches[0]!.type !== 'file' ||
    found.value.truncated || found.value.incomplete) {
    throw new Error('supervised search missed the fixture file')
  }
  const copiedSearch = await files.search({ ...origin } as OriginRef, root, [], budget(), file)
  if (copiedSearch.ok || 'value' in copiedSearch) throw new Error('a copied origin reached search')
  const emptyQuery = await files.search(origin, root, [], budget(), '   ')
  if (emptyQuery.ok || 'value' in emptyQuery) throw new Error('an empty search query was accepted')
}
