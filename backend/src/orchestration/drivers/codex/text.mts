import { execFile } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)

// This catalog lives in the standalone agent's temporary directory. Preserve the
// installed model, pricing, context limits and login. Project threads never use it.
export async function textCatalog(command: string, cwd: string, model: string, signal?: AbortSignal) {
  try {
    const { stdout } = await exec(command, ['debug', 'models', '--bundled'], {
      cwd,
      signal,
      windowsHide: true,
      timeout: 5000,
      maxBuffer: 16 * 1024 * 1024,
    })
    const entry = JSON.parse(stdout).models.find((m: { slug: string }) => m.slug === model)
    if (entry?.tool_mode !== 'code_mode_only' || !entry.supports_search_tool) return
    const file = path.join(cwd, 'text-model.json')
    await writeFile(
      file,
      JSON.stringify({
        models: [
          {
            ...entry,
            tool_mode: null,
            multi_agent_version: null,
            experimental_supported_tools: [],
            apply_patch_tool_type: null,
            node_repl_disabled: true,
            shell_type: 'disabled',
          },
        ],
      }),
      { flag: 'wx' }
    )
    return file
  } catch {
    // Older CLIs may have no bundled-catalog export. Keep the standard text profile.
    signal?.throwIfAborted()
  }
}
