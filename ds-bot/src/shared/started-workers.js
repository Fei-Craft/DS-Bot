/** The Workers a `worker_start` or `worker_batch` result names; none when the call failed. */
export function startedWorkers(result) {
  try {
    return [JSON.parse(result)].flat().filter(worker => worker?.worker_id)
      .map(({ worker_id: id, title }) => ({ id, title }))
  } catch { return [] }
}
