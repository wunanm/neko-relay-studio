// Never infer pre-submission from a 503 alone. Match the CLI's terminal
// model-selection rejection for the exact requested ID, without stdout.
export function rejectedBeforeStart({
  code,
  exitSignal,
  args,
  out,
  err,
}: {
  code: number | null
  exitSignal: string | null
  args: string[]
  out: string
  err: string
}) {
  if (
    code === null ||
    !Number.isInteger(code) ||
    code <= 0 ||
    exitSignal ||
    out.trim() ||
    args[0] !== '--model'
  )
    return false
  const model = args[1]
  if (!/^[a-zA-Z0-9._-]{2,80}$/.test(model)) return false
  const lines = err.trim().split(/\r?\n/)
  return lines.some(
    (line) =>
      /^(?:Error: |Print mode: |E\d{4} [\d:.]+ +\d+ printmode\.go:\d+\] Print mode: )?invalid model selection /.test(
        line
      ) &&
      line.endsWith(
        `invalid model selection (--model "${model}" --effort ""): model ${model} is not recognized as a known model or custom model in settings`
      )
  )
}

// A rejected model selection never entered inference. Refresh the live
// directory once, recheck the original binding, and keep the exact same seat.
export async function consultWithCatalog<
  Request extends { consultation?: boolean; signal?: AbortSignal },
  Result,
>(invoke: (input: Request) => Promise<Result>, request: Request, confirm: () => boolean | Promise<boolean>) {
  try {
    return await invoke(request)
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !('code' in error) ||
      error.code !== 'AGY_MODEL_REJECTED' ||
      ('usage' in error && error.usage) ||
      !request.consultation ||
      request.signal?.aborted
    )
      throw error
    const ready = await Promise.resolve()
      .then(confirm)
      .catch(() => false)
    if (!ready || request.signal?.aborted) throw error
    return invoke(request)
  }
}
