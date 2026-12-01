/**
 * Async push queue used by transports to expose process or protocol events as
 * an async iterator.
 */
export class AsyncQueue {
  constructor() {
    this.values = []
    this.waiters = []
    this.ended = false
  }

  push(value) {
    if (this.ended) return
    const waiter = this.waiters.shift()
    if (waiter === undefined) this.values.push(value)
    else waiter.resolve({ value, done: false })
  }

  end() {
    if (this.ended) return
    this.ended = true
    for (const waiter of this.waiters.splice(0)) waiter.resolve({ value: undefined, done: true })
  }

  next() {
    if (this.values.length > 0) return Promise.resolve({ value: this.values.shift(), done: false })
    if (this.ended) return Promise.resolve({ value: undefined, done: true })
    return new Promise(resolve => {
      this.waiters.push({ resolve })
    })
  }

  [Symbol.asyncIterator]() {
    return this
  }
}
