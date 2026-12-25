/** Keep an unmapped directory idle until cancellation, without emitting a ready frame. */
export function parkedWatch(signal: AbortSignal): AsyncIterable<'ready' | 'change'> {
  return {
    [Symbol.asyncIterator]() {
      let pending: Promise<IteratorReturnResult<undefined>> | undefined
      return {
        next() {
          pending ??= new Promise(resolve => {
            const finish = () => { resolve({ done: true, value: undefined }) }
            if (signal.aborted) finish()
            else signal.addEventListener('abort', finish, { once: true })
          })
          return pending
        },
      }
    },
  }
}
